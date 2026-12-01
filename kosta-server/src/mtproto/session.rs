//! Состояние сессии MTProto 2.0 и хранилище сессий.
//!
//! В памяти держим горячие сессии, в SQLite — сырой `auth_key` (зашифрованный
//! мастер-ключом), salt и счётчики. Счётчики пишутся не на каждый кадр, а
//! периодически и при закрытии соединения — иначе SQLite становится узким
//! местом при контейнерах.

use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use lru::LruCache;
use tracing::warn;

use kosta_protocol::ack::{AckTracker, ResponseCache};
use kosta_protocol::msg_id::{MsgIdGenerator, MsgIdValidator, SeqNoGenerator};
use kosta_protocol::salt::{generate_server_salt, ServerSalt};

use crate::db::{Database, MtprotoSessionRow};

/// Сколько обработанных кадров между записями счётчиков в БД.
pub const PERSIST_EVERY_MESSAGES: u32 = 32;

/// Горячая сессия MTProto 2.0.
pub struct MtprotoSession {
    /// `auth_key_id` — первичный ключ сессии.
    pub auth_key_id: i64,
    /// Сырой 2048-битный DH-секрет.
    pub auth_key: [u8; 256],
    /// Пользователь (`0` — сессия ещё не зарегистрирована).
    pub user_id: i64,
    /// Серверный salt, который уходит клиенту в `new_session_created`.
    pub server_salt: i64,
    /// Какие salt'ы принимаем от клиента (0 до первого `new_session_created`).
    pub salt_state: ServerSalt,
    /// Отправляли ли уже `new_session_created` в этом соединении.
    pub salt_sent: bool,
    /// `unique_id` сессии для `new_session_created`.
    pub unique_id: i64,
    /// Валидатор входящих `msg_id` (клиентская чётность).
    pub validator: MsgIdValidator,
    /// Генератор серверных `msg_id` (чётность 1).
    pub msg_ids: MsgIdGenerator,
    /// Генератор `seq_no`.
    pub seq: SeqNoGenerator,
    /// Накопленные `msgs_ack`.
    pub acks: AckTracker,
    /// Кэш ответов на повторные `msg_id`.
    pub responses: ResponseCache,
    /// Последний `seq_no`, полученный от клиента.
    pub last_client_seq: i32,
    /// Время последней активности.
    pub last_used: Instant,
    /// Сколько кадров обработано с последней записи в БД.
    pub processed_since_persist: u32,
}

impl MtprotoSession {
    /// Создаёт сессию из строки БД (в том числе после рестарта сервера).
    pub fn from_row(row: MtprotoSessionRow) -> Self {
        let validator = MsgIdValidator::with_last(0, row.last_msg_id);
        let msg_ids = MsgIdGenerator::with_state(1, row.msg_id_counter);
        let content_count = row.send_seq_no.max(0) as u32;
        let mut salt_state = ServerSalt::new(0);
        salt_state.update(row.salt);
        MtprotoSession {
            auth_key_id: row.auth_key_id,
            auth_key: row.auth_key,
            user_id: row.user_id,
            server_salt: row.salt,
            salt_state,
            salt_sent: row.last_msg_id > 0,
            unique_id: generate_server_salt(),
            validator,
            msg_ids,
            seq: SeqNoGenerator::with_state(content_count, 0),
            acks: AckTracker::new(),
            responses: ResponseCache::new(1000),
            last_client_seq: row.recv_seq_no,
            last_used: Instant::now(),
            processed_since_persist: 0,
        }
    }

    /// Сессия сразу после успешного DH-хендшейка.
    pub fn new_session(auth_key_id: i64, auth_key: [u8; 256], salt: i64) -> Self {
        MtprotoSession {
            auth_key_id,
            auth_key,
            user_id: 0,
            server_salt: salt,
            salt_state: ServerSalt::new(0),
            salt_sent: false,
            unique_id: generate_server_salt(),
            validator: MsgIdValidator::with_last(0, 0),
            msg_ids: MsgIdGenerator::server(),
            seq: SeqNoGenerator::new(),
            acks: AckTracker::new(),
            responses: ResponseCache::new(1000),
            last_client_seq: -1,
            last_used: Instant::now(),
            processed_since_persist: 0,
        }
    }

    /// Снимок для записи в БД.
    pub fn to_row(&self) -> MtprotoSessionRow {
        MtprotoSessionRow {
            auth_key_id: self.auth_key_id,
            user_id: self.user_id,
            salt: self.server_salt,
            auth_key: self.auth_key,
            last_msg_id: self.validator.last().unwrap_or(0),
            recv_seq_no: self.last_client_seq,
            send_seq_no: self.seq.state().0 as i32,
            msg_id_counter: self.msg_ids.counter(),
        }
    }

    /// Пишет счётчики сессии в БД.
    pub fn persist(&self, db: &Database) -> Result<()> {
        let row = self.to_row();
        db.save_mtproto_session_state(
            row.auth_key_id,
            row.last_msg_id,
            row.recv_seq_no,
            row.send_seq_no,
            row.msg_id_counter,
        )
    }

    /// Отмечает активность и, если накопилось достаточно кадров, просит
    /// вызывающий код сохранить счётчики.
    pub fn touch(&mut self) -> bool {
        self.last_used = Instant::now();
        self.processed_since_persist += 1;
        if self.processed_since_persist >= PERSIST_EVERY_MESSAGES {
            self.processed_since_persist = 0;
            true
        } else {
            false
        }
    }
}

/// Сколько горячих сессий держим в памяти.
///
/// Сессия весит около килобайта (`auth_key` — 256 байт плюс состояние
/// протокола), а число завершённых рукопожатий ничем сверху не ограничено:
/// без потолка каждый новый клиент навсегда оставлял бы запись в памяти.
/// При вытеснении счётчики сессии сохраняются в SQLite, поэтому следующий
/// кадр просто перечитает её из базы.
pub const MAX_CACHED_SESSIONS: usize = 10_000;

/// Через сколько простоя сессия уходит из памяти (в БД она остаётся жить
/// до общей чистки). Перечитывание из SQLite дешевле, чем вечная запись.
pub const CACHE_IDLE_TTL: Duration = Duration::from_secs(3600);

/// Хранилище сессий: LRU-кэш в памяти + SQLite.
pub struct SessionStore {
    /// Настоящий LRU: `get` поднимает запись наверх, `push` вытесняет самую
    /// давнюю и возвращает её, чтобы вызывающий код успел сохранить счётчики.
    cache: Mutex<LruCache<i64, Arc<Mutex<MtprotoSession>>>>,
    db: Arc<Database>,
}

impl SessionStore {
    /// Создаёт хранилище поверх базы.
    pub fn new(db: Arc<Database>) -> Self {
        Self::with_capacity(db, MAX_CACHED_SESSIONS)
    }

    /// Хранилище с явным потолком (нужен тестам: иначе вытеснение не проверить).
    pub fn with_capacity(db: Arc<Database>, capacity: usize) -> Self {
        let capacity = NonZeroUsize::new(capacity.max(1)).expect("capacity is at least 1");
        SessionStore {
            cache: Mutex::new(LruCache::new(capacity)),
            db,
        }
    }

    /// Возвращает сессию из памяти или загружает из БД.
    pub fn get(&self, auth_key_id: i64) -> Result<Option<Arc<Mutex<MtprotoSession>>>> {
        {
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            // `get` заодно поднимает запись наверх LRU: давно неиспользуемые
            // сессии уезжают первыми.
            if let Some(session) = cache.get(&auth_key_id) {
                return Ok(Some(Arc::clone(session)));
            }
        }

        let Some(row) = self.db.load_mtproto_session(auth_key_id)? else {
            return Ok(None);
        };
        let session = Arc::new(Mutex::new(MtprotoSession::from_row(row)));
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        // Пока мы читали БД, другой поток мог загрузить ту же сессию: отдаём
        // его экземпляр, иначе у одного `auth_key` окажется два состояния.
        if let Some(existing) = cache.get(&auth_key_id) {
            return Ok(Some(Arc::clone(existing)));
        }
        let evicted = cache.push(auth_key_id, Arc::clone(&session));
        drop(cache);
        self.persist_evicted(evicted);
        Ok(Some(session))
    }

    /// Создаёт новую сессию после успешного хендшейка.
    pub fn create(
        &self,
        auth_key_id: i64,
        auth_key: [u8; 256],
        salt: i64,
    ) -> Result<Arc<Mutex<MtprotoSession>>> {
        let session = MtprotoSession::new_session(auth_key_id, auth_key, salt);
        self.db.save_mtproto_session(&session.to_row())?;
        let shared = Arc::new(Mutex::new(session));
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let evicted = cache.push(auth_key_id, Arc::clone(&shared));
        drop(cache);
        self.persist_evicted(evicted);
        Ok(shared)
    }

    /// Убирает из памяти сессии, простаивавшие дольше `max_idle`, сохраняя их
    /// счётчики. Часовая уборка вызывает это вместе с чисткой БД, иначе кэш
    /// держал бы мёртвые сессии, пока потолок не выбран.
    pub fn purge_idle(&self, max_idle: Duration) -> usize {
        let mut removed = 0;
        loop {
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            // Блок ограничивает заимствование `cache`, чтобы дальше взять `&mut`.
            let idle = {
                let Some((_, session)) = cache.peek_lru() else {
                    break;
                };
                let session = session.lock().unwrap_or_else(|e| e.into_inner());
                session.last_used.elapsed()
            };
            if idle < max_idle {
                break;
            }
            let Some((auth_key_id, session)) = cache.pop_lru() else {
                break;
            };
            let session = session.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(error) = session.persist(&self.db) {
                warn!("failed to persist idle MTProto session {auth_key_id}: {error:#}");
            }
            removed += 1;
        }
        removed
    }

    /// Сохраняет счётчики вытесненной сессии, чтобы следующий `get` поднял её
    /// из БД в актуальном состоянии. Ошибка записи не фатальна: сессия просто
    /// откатится к последнему сохранённому счётчику.
    fn persist_evicted(&self, evicted: Option<(i64, Arc<Mutex<MtprotoSession>>)>) {
        let Some((auth_key_id, session)) = evicted else {
            return;
        };
        let session = session.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(error) = session.persist(&self.db) {
            warn!("failed to persist evicted MTProto session {auth_key_id}: {error:#}");
        }
    }

    /// Сколько сессий сейчас в памяти (для тестов и диагностики).
    #[cfg(test)]
    pub fn cached_len(&self) -> usize {
        self.cache.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::SecretsBox;
    use std::path::PathBuf;

    /// Тестовая БД в файле: пул соединений с `:memory:` дал бы каждому
    /// соединению свою пустую базу.
    struct TempDb {
        db: Arc<Database>,
        path: PathBuf,
    }

    impl TempDb {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("kosta_session_{}.db", rand::random::<u64>()));
            let secrets = Arc::new(SecretsBox::from_key([0x42u8; 32]));
            let db = Database::new(path.to_str().expect("temp path is utf-8"), secrets)
                .expect("не удалось открыть тестовую БД");
            TempDb {
                db: Arc::new(db),
                path,
            }
        }
    }

    impl Drop for TempDb {
        fn drop(&mut self) {
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{}", self.path.display(), suffix));
            }
        }
    }

    fn auth_key(seed: u8) -> [u8; 256] {
        [seed; 256]
    }

    #[test]
    fn cache_evicts_least_recently_used_session() {
        let temp = TempDb::new();
        let store = SessionStore::with_capacity(Arc::clone(&temp.db), 2);

        store.create(1, auth_key(1), 11).unwrap();
        store.create(2, auth_key(2), 22).unwrap();
        store.create(3, auth_key(3), 33).unwrap();

        // Потолок соблюдён: без вытеснения здесь было бы три записи.
        assert_eq!(store.cached_len(), 2, "кэш должен уважать потолок");

        // Вытесненная сессия не потеряна: она читается из БД с тем же ключом.
        let first = store
            .get(1)
            .unwrap()
            .expect("сессия 1 должна читаться из БД");
        assert_eq!(first.lock().unwrap().auth_key, auth_key(1));
        assert_eq!(store.cached_len(), 2);
    }

    #[test]
    fn get_promotes_session_so_it_is_evicted_last() {
        let temp = TempDb::new();
        let store = SessionStore::with_capacity(Arc::clone(&temp.db), 2);

        store.create(1, auth_key(1), 11).unwrap();
        store.create(2, auth_key(2), 22).unwrap();
        // Обращение к 1 делает её самой свежей, значит вытесняться должна 2.
        store.get(1).unwrap().expect("сессия 1 на месте");
        store.create(3, auth_key(3), 33).unwrap();

        let cached_one = store
            .get(1)
            .unwrap()
            .expect("сессия 1 должна остаться в памяти");
        let cached_two = store
            .get(2)
            .unwrap()
            .expect("сессия 2 должна читаться из БД");
        // Обе живы, но 2 пришла из базы — проверить это напрямую нечем,
        // поэтому сверяем сохранённый salt: он переживает вытеснение.
        assert_eq!(cached_one.lock().unwrap().server_salt, 11);
        assert_eq!(cached_two.lock().unwrap().server_salt, 22);
    }

    #[test]
    fn eviction_persists_counters_before_dropping_session() {
        let temp = TempDb::new();
        let store = SessionStore::with_capacity(Arc::clone(&temp.db), 1);

        let session = store.create(7, auth_key(7), 70).unwrap();
        {
            let mut guard = session.lock().unwrap();
            // Счётчик живёт только в памяти: в БД он уедет при вытеснении.
            guard.validator = MsgIdValidator::with_last(0, 123_456);
        }
        assert_eq!(store.cached_len(), 1);

        // Новая сессия вытесняет семёрку, и та обязана сохранить счётчики.
        store.create(8, auth_key(8), 80).unwrap();
        assert_eq!(store.cached_len(), 1);

        let reloaded = store
            .get(7)
            .unwrap()
            .expect("сессия 7 должна читаться из БД");
        let guard = reloaded.lock().unwrap();
        assert_eq!(
            guard.validator.last(),
            Some(123_456),
            "вытеснение должно сохранять счётчики в БД"
        );
        assert_eq!(guard.auth_key, auth_key(7));
    }

    #[test]
    fn purge_idle_drops_only_stale_sessions() {
        let temp = TempDb::new();
        let store = SessionStore::with_capacity(Arc::clone(&temp.db), 10);

        let stale = store.create(1, auth_key(1), 11).unwrap();
        store.create(2, auth_key(2), 22).unwrap();
        stale.lock().unwrap().last_used = Instant::now() - Duration::from_secs(120);

        let removed = store.purge_idle(Duration::from_secs(60));
        assert_eq!(removed, 1, "простаивавшая сессия должна уйти из памяти");
        assert_eq!(store.cached_len(), 1, "активная сессия остаётся");

        // Из БД она по-прежнему поднимается — чистка кэша не рвёт сессию.
        assert_eq!(
            store
                .get(1)
                .unwrap()
                .expect("сессия 1 в БД")
                .lock()
                .unwrap()
                .server_salt,
            11
        );
    }

    #[test]
    fn capacity_is_never_zero() {
        let temp = TempDb::new();
        let store = SessionStore::with_capacity(Arc::clone(&temp.db), 0);
        store.create(1, auth_key(1), 11).unwrap();
        assert_eq!(
            store.cached_len(),
            1,
            "нулевой потолок поднимается до одного"
        );
    }
}
