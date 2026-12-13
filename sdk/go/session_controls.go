package heimdall

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/sessionsv06"
)

type SessionPageQuery = sessionsv06.PageQuery
type SessionInfo = sessionsv06.SessionInfo
type SessionPage = sessionsv06.Page
type ProviderCleanupStatus = sessionsv06.ProviderCleanupStatus

const (
	ProviderCleanupConfirmed = sessionsv06.ProviderCleanupConfirmed
	ProviderCleanupPending   = sessionsv06.ProviderCleanupPending
	ProviderCleanupUnknown   = sessionsv06.ProviderCleanupUnknown
)

type SessionStatus struct {
	OperationID     string                `json:"operationId"`
	Status          string                `json:"status"`
	Revision        int64                 `json:"revision"`
	Replayed        bool                  `json:"replayed"`
	ProviderCleanup ProviderCleanupStatus `json:"providerCleanup"`
}
type SessionControls struct{ b *boundIdentity }

func (c *Client) Sessions() *SessionControls {
	if c == nil || c.bound == nil {
		return nil
	}
	return &SessionControls{b: c.bound}
}

func (s *SessionControls) authorize(ctx context.Context, actor *Principal, request SessionManagementRequest) (sessionsv06.Actor, error) {
	if ctx == nil || s == nil || s.b == nil {
		return sessionsv06.Actor{}, ErrInvalidArgument
	}
	b := s.b
	auth := b.client.authentication
	if !auth.Owns(actor) {
		return sessionsv06.Actor{}, ErrUnauthenticated
	}
	id := actor.Identity()
	principal, err := contract.EncodeIdentity(id.Issuer, id.Subject)
	if err != nil {
		return sessionsv06.Actor{}, err
	}
	who := sessionsv06.Actor{Principal: principal}
	action := map[string]string{"list": "sessions.list", "revoke": "sessions.revoke", "revokeAll": "sessions.revoke_all", "revokeByClient": "sessions.revoke_by_client", "retryProviderCleanup": "sessions.retry_provider_cleanup"}[request.Action]
	allowed, err := auth.CheckPermission(ctx, actor, "", action, b.cfg.OpenFGA.ModelID, b.cfg.ManifestVersion, func(ctx context.Context) (bool, error) {
		return b.sessions.CanManage(ctx, who, request)
	})
	if err != nil {
		return sessionsv06.Actor{}, err
	}
	if !allowed {
		return sessionsv06.Actor{}, ErrForbidden
	}
	return who, nil
}

func (s *SessionControls) List(ctx context.Context, actor *Principal, subject string, page SessionPageQuery) (SessionPage, error) {
	who, err := s.authorize(ctx, actor, SessionManagementRequest{Action: "list", Target: subject})
	if err != nil {
		return SessionPage{}, err
	}
	return s.b.sessions.List(ctx, who, subject, page)
}

func (s *SessionControls) change(ctx context.Context, actor *Principal, action, target, idempotencyKey string) (SessionStatus, error) {
	who, err := s.authorize(ctx, actor, SessionManagementRequest{Action: action, Target: target})
	if err != nil {
		return SessionStatus{}, err
	}
	runtime := s.b.sessions
	apply := runtime.Revoke
	switch action {
	case "revokeAll":
		apply = runtime.RevokeAll
	case "revokeByClient":
		apply = runtime.RevokeByClient
	}
	receipt, err := apply(ctx, who, target, idempotencyKey)
	if err != nil {
		return SessionStatus{}, err
	}
	var cleanup ProviderCleanupStatus
	if action == "revokeByClient" {
		cleanup = runtime.CleanupClientOperation(ctx, target, idempotencyKey)
	} else {
		cleanup = runtime.CleanupOperation(ctx, idempotencyKey)
	}
	return SessionStatus{
		OperationID: idempotencyKey, Status: "confirmed", Revision: receipt.Revision, Replayed: receipt.Replayed,
		ProviderCleanup: cleanup,
	}, nil
}

func (s *SessionControls) Revoke(ctx context.Context, actor *Principal, sessionID, idempotencyKey string) (SessionStatus, error) {
	return s.change(ctx, actor, "revoke", sessionID, idempotencyKey)
}
func (s *SessionControls) RevokeAll(ctx context.Context, actor *Principal, subject, idempotencyKey string) (SessionStatus, error) {
	return s.change(ctx, actor, "revokeAll", subject, idempotencyKey)
}
func (s *SessionControls) RevokeByClient(ctx context.Context, actor *Principal, clientID, idempotencyKey string) (SessionStatus, error) {
	return s.change(ctx, actor, "revokeByClient", clientID, idempotencyKey)
}

// RetryProviderCleanup processes one bounded batch for an explicitly authorized client.
func (s *SessionControls) RetryProviderCleanup(ctx context.Context, actor *Principal, clientID string) (ProviderCleanupStatus, error) {
	who, err := s.authorize(ctx, actor, SessionManagementRequest{Action: "retryProviderCleanup", Target: clientID})
	if err != nil {
		return "", err
	}
	return s.b.sessions.RetryProviderCleanup(ctx, who, clientID)
}

func (s *SessionControls) Refresh(ctx context.Context, credential SessionCredential) (IssuedSession, error) {
	if s == nil || s.b == nil || ctx == nil {
		return IssuedSession{}, ErrInvalidArgument
	}
	if !validSessionHandle(credential.Handle) {
		return IssuedSession{}, ErrUnauthenticated
	}
	if err := s.b.storage.Ready(ctx); err != nil {
		return IssuedSession{}, err
	}
	family, err := s.b.sessions.Refresh(ctx, credential.ClientID, sessionsv06.Use{Handle: credential.Handle})
	if err != nil {
		return IssuedSession{}, err
	}
	return IssuedSession{SessionCredential: credential, SessionID: family.FamilyID, ExpiresAt: family.ExpiresAt}, nil
}
