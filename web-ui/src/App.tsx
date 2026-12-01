// Корневой компонент: только разметка и раскладка готовых пропсов.
//
// Всё состояние и побочные эффекты живут в `state/useMessenger`, который
// собирает домены (сессия, чаты, лента, набор, WebSocket).
import { AuthScreen } from './components/AuthScreen';
import { ChatPanel } from './components/ChatPanel';
import { Sidebar } from './components/Sidebar';
import { ChatInfoModal } from './components/modals/ChatInfoModal';
import { NewChatModal } from './components/modals/NewChatModal';
import { NewGroupModal } from './components/modals/NewGroupModal';
import { ProfileModal } from './components/modals/ProfileModal';
import { SearchPalette } from './components/SearchPalette';
import { Lightbox } from './components/ui/Lightbox';
import { ToastViewport } from './components/ui/ToastViewport';
import { useMessenger } from './state/useMessenger';

export function App() {
  const app = useMessenger();
  const session = app.session;

  if (!session) {
    return (
      <>
        <AuthScreen
          loading={app.authLoading}
          error={app.authError}
          onSubmit={app.handleAuth}
        />
        <ToastViewport toasts={app.toasts} onDismiss={app.removeToast} />
      </>
    );
  }

  return (
    <>
      <div className="app-shell flex h-[100dvh] w-full overflow-hidden">
        <Sidebar
          me={app.me}
          fallbackPhone={session.phone}
          chats={app.chats}
          loading={app.chatsLoading}
          activeChatId={app.activeChatId}
          wsStatus={app.wsStatus}
          theme={app.theme}
          searchInputRef={app.searchInputRef}
          onToggleTheme={app.toggleTheme}
          onSelectChat={app.selectChat}
          onNewChat={() => app.setModal('new-chat')}
          onNewGroup={() => app.setModal('new-group')}
          onOpenProfile={() => app.setModal('profile')}
          onTogglePin={app.handleToggleChatPin}
          onToggleArchive={app.handleToggleChatArchive}
          onMute={app.muteChat}
          onMarkUnread={app.markChatUnread}
          onMarkRead={app.markChatRead}
          onDeleteChat={app.deleteChat}
          className={app.activeChatId !== null ? 'hidden md:flex' : 'flex'}
        />

        <ChatPanel
          api={app.api}
          chat={app.activeChat}
          details={app.details}
          messages={app.messages}
          historyLoading={app.historyLoading}
          loadingMore={app.loadingMore}
          hasMore={app.hasMore}
          typingLabel={app.typingLabel}
          wsStatus={app.wsStatus}
          unreadDividerMessageId={app.unreadDividerMessageId}
          myUserId={app.me?.user_id ?? 0}
          replyTo={app.replyToView}
          editing={app.editingView}
          onCancelReply={app.handleCancelReply}
          onCancelEdit={app.handleCancelEdit}
          onEditSubmit={app.handleEditSubmit}
          onBack={app.backToChats}
          onOpenInfo={app.openChatInfo}
          onSend={app.handleSend}
          onUpload={app.handleUpload}
          onLoadMore={app.handleLoadMore}
          onTypingInput={app.handleTypingInput}
          onOpenImage={app.handleOpenImage}
          onDownload={app.handleMediaDownload}
          onCopyMessage={app.handleCopyMessage}
          onReplyMessage={app.handleReplyMessage}
          onEditMessage={app.handleEditMessage}
          onDeleteMessage={app.handleDeleteMessage}
          onToggleReaction={app.handleToggleReaction}
          pinnedMessage={app.pinnedMessage}
          canPin={app.activeChat?.is_group ? (app.details?.is_admin ?? false) : true}
          onTogglePin={app.handleTogglePin}
          scrollToMessageId={app.scrollToMessageId}
          onScrollToMessageDone={app.scrollToMessageDone}
          initialDraft={
            app.activeChatId !== null ? app.drafts.get(app.activeChatId) : ''
          }
          onDraftChange={(chatId, text) => app.drafts.set(chatId, text)}
          className={app.activeChatId !== null ? 'flex' : 'hidden md:flex'}
        />
      </div>

      <ToastViewport toasts={app.toasts} onDismiss={app.removeToast} />

      {app.lightbox && (
        <Lightbox
          src={app.lightbox.url}
          title={app.lightbox.message.media_name?.trim() || 'Изображение'}
          caption={app.lightbox.message.text.trim() || undefined}
          onClose={app.closeLightbox}
          onDownload={() => app.handleMediaDownload(app.lightbox!.message)}
        />
      )}

      {app.modal === 'new-chat' && (
        <NewChatModal
          api={app.api}
          toast={app.toast}
          onClose={() => app.setModal(null)}
          onCreated={app.onChatCreated}
        />
      )}

      {app.modal === 'new-group' && (
        <NewGroupModal
          api={app.api}
          toast={app.toast}
          onClose={() => app.setModal(null)}
          onCreated={app.onChatCreated}
        />
      )}

      {app.modal === 'info' && app.activeChatId !== null && (
        <ChatInfoModal
          api={app.api}
          toast={app.toast}
          chatId={app.activeChatId}
          myUserId={app.me?.user_id ?? 0}
          initialDetails={app.details}
          onClose={() => app.setModal(null)}
          onDetailsChange={app.onDetailsUpdated}
          onChatsChanged={() => void app.refreshChats({ silent: true })}
          onLeftChat={app.onLeftChat}
        />
      )}

      {app.modal === 'profile' && (
        <ProfileModal
          api={app.api}
          me={app.me}
          fallbackPhone={session.phone}
          theme={app.theme}
          onThemeChange={app.setTheme}
          wsStatus={app.wsStatus}
          notifications={app.notifications}
          sessionPersisted={session.persist}
          onTogglePersistence={app.setPersist}
          onProfileChange={app.handleProfileChange}
          onLogout={app.handleLogout}
          onClose={() => app.setModal(null)}
        />
      )}

      {app.paletteOpen && (
        <SearchPalette
          api={app.api}
          chats={app.chats}
          onClose={() => app.setPaletteOpen(false)}
          onOpenChat={app.openChat}
          onOpenMessage={app.openMessage}
          onStartChat={(user) => void app.startChat(user)}
        />
      )}
    </>
  );
}
