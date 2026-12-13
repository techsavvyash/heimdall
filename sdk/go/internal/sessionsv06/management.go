package sessionsv06

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func (r *Runtime) actor(input Actor) (Actor, error) {
	principal := input.Principal
	if strings.HasPrefix(principal, "user:") {
		id, err := contract.DecodeIdentity(principal)
		if err == nil && id.Issuer == r.deployment.Issuer && !strings.ContainsRune(id.Subject, 0) {
			return input, nil
		}
		return Actor{}, contract.ErrUnauthenticated
	}
	if !identifier.MatchString(principal) {
		return Actor{}, contract.ErrUnauthenticated
	}
	return input, nil
}

func (r *Runtime) selector(request ManagementRequest) (string, string, error) {
	target := request.Target
	switch request.Action {
	case "list", "revokeAll":
		selected, err := subjectPrincipal(r.deployment, target)
		return "human", selected, err
	case "revoke":
		if familyIDPattern.MatchString(target) {
			return "family", target, nil
		}
	case "revokeByClient":
		_, human := r.clients[target]
		_, agent := r.agentClients[target]
		if human || agent {
			return "client", target, nil
		}
	case "retryProviderCleanup":
		if _, ok := r.clients[target]; ok {
			return "client", target, nil
		}
	}
	return "", "", contract.ErrInvalidArgument
}

func (r *Runtime) management(ctx context.Context, p projection) ([]byte, error) {
	var err error
	p.Binding, err = json.Marshal(struct {
		binding.Scope
		Version int `json:"version"`
	}{
		Scope: binding.Scope{
			ProductID: r.deployment.ProductID, Environment: r.deployment.Environment,
			Issuer: r.deployment.Issuer, Audience: r.deployment.Audience, ClientID: "sessions-management",
		},
		Version: 1,
	})
	if err != nil {
		return nil, contract.ErrUnavailable
	}
	return applySession(ctx, r.db, p)
}

func (r *Runtime) admin(ctx context.Context, actor Actor, request ManagementRequest) (bool, error) {
	if r.options.AuthorizeManagement == nil {
		return false, nil
	}
	return dependency(ctx, func(ctx context.Context) (bool, error) {
		return r.options.AuthorizeManagement(ctx, r.deployment, actor, request)
	})
}

// CanManage is a read-only authorization input for the facade. The mutation
// repeats the ownership check under the same lock as its cutoff and receipt.
func (r *Runtime) CanManage(ctx context.Context, actor Actor, request ManagementRequest) (bool, error) {
	if err := checkContext(ctx); err != nil {
		return false, err
	}
	who, err := r.actor(actor)
	if err != nil {
		return false, err
	}
	selector, target, err := r.selector(request)
	if err != nil {
		return false, err
	}
	if selector == "human" && target == who.Principal {
		return true, nil
	}
	if selector == "family" && strings.HasPrefix(who.Principal, "user:") {
		raw, err := r.management(ctx, projection{Op: "owns", Actor: who.Principal, Target: target})
		if err != nil {
			return false, err
		}
		var result struct {
			Owns *bool `json:"owns"`
		}
		if json.Unmarshal(raw, &result) != nil || result.Owns == nil {
			return false, contract.ErrUnavailable
		}
		if *result.Owns {
			return true, nil
		}
	}
	return r.admin(ctx, who, request)
}

func (r *Runtime) List(ctx context.Context, actor Actor, subject string, page PageQuery) (Page, error) {
	if err := checkContext(ctx); err != nil {
		return Page{}, err
	}
	who, err := r.actor(actor)
	if err != nil {
		return Page{}, err
	}
	limit := page.Limit
	if limit == 0 {
		limit = 25
	}
	if limit < 1 || limit > 100 {
		return Page{}, contract.ErrInvalidArgument
	}
	request := ManagementRequest{Action: "list", Target: subject}
	_, target, err := r.selector(request)
	if err != nil {
		return Page{}, err
	}
	if target != who.Principal {
		allowed, err := r.admin(ctx, who, request)
		if err != nil {
			return Page{}, err
		}
		if !allowed {
			return Page{}, contract.ErrForbidden
		}
	}
	pos, err := openCursor(r.options.Cipher, r.deployment, who.Principal, target, page.Cursor)
	if err != nil {
		return Page{}, err
	}
	raw, err := r.management(ctx, projection{
		Op: "list", Actor: who.Principal, Target: target, Limit: limit, AfterTime: pos.At, AfterID: pos.ID,
	})
	if err != nil {
		return Page{}, err
	}
	var result Page
	if json.Unmarshal(raw, &result) != nil || result.Sessions == nil || len(result.Sessions) > limit+1 {
		return Page{}, contract.ErrUnavailable
	}
	for _, info := range result.Sessions {
		if !familyIDPattern.MatchString(info.SessionID) || !contract.ValidClientID(info.ClientID) ||
			!millis(info.CreatedAt) || !millis(info.LastSeenAt) || !millis(info.ExpiresAt) ||
			info.LastSeenAt < info.CreatedAt || info.ExpiresAt <= info.CreatedAt ||
			info.RevokedAt != 0 && (!millis(info.RevokedAt) || info.RevokedAt < info.CreatedAt) ||
			!validLabel(info.DeviceLabel) {
			return Page{}, contract.ErrUnavailable
		}
	}
	if len(result.Sessions) > limit {
		last := result.Sessions[limit-1]
		result.NextCursor, err = sealCursor(r.options.Cipher, r.deployment, who.Principal, target, last.CreatedAt, last.SessionID)
		if err != nil {
			return Page{}, err
		}
		result.Sessions = result.Sessions[:limit]
	}
	return result, nil
}

func (r *Runtime) Revoke(ctx context.Context, actor Actor, target, operationID string) (binding.Receipt, error) {
	return r.revoke(ctx, actor, ManagementRequest{Action: "revoke", Target: target}, operationID)
}

func (r *Runtime) RevokeAll(ctx context.Context, actor Actor, target, operationID string) (binding.Receipt, error) {
	return r.revoke(ctx, actor, ManagementRequest{Action: "revokeAll", Target: target}, operationID)
}

func (r *Runtime) RevokeByClient(ctx context.Context, actor Actor, target, operationID string) (binding.Receipt, error) {
	return r.revoke(ctx, actor, ManagementRequest{Action: "revokeByClient", Target: target}, operationID)
}

func (r *Runtime) revoke(ctx context.Context, actor Actor, request ManagementRequest, operationID string) (binding.Receipt, error) {
	if err := checkContext(ctx); err != nil {
		return binding.Receipt{}, err
	}
	who, err := r.actor(actor)
	if err != nil {
		return binding.Receipt{}, err
	}
	if !identifier.MatchString(operationID) {
		return binding.Receipt{}, contract.ErrInvalidArgument
	}
	selector, target, err := r.selector(request)
	if err != nil {
		return binding.Receipt{}, err
	}
	p := projection{Op: "revoke", Actor: who.Principal, Selector: selector, Target: target, OperationID: operationID}
	if selector == "family" || selector == "human" && who.Principal == target {
		raw, err := r.management(ctx, p)
		if !errors.Is(err, contract.ErrForbidden) {
			if err != nil {
				return binding.Receipt{}, err
			}
			return readReceipt(raw)
		}
	}
	allowed, err := r.admin(ctx, who, request)
	if err != nil {
		return binding.Receipt{}, err
	}
	if !allowed {
		return binding.Receipt{}, contract.ErrForbidden
	}
	p.Admin = true
	raw, err := r.management(ctx, p)
	if err != nil {
		return binding.Receipt{}, err
	}
	return readReceipt(raw)
}

func readReceipt(raw []byte) (binding.Receipt, error) {
	var row struct {
		Revision int64
		Replayed *bool
	}
	if json.Unmarshal(raw, &row) != nil || !millis(row.Revision) || row.Replayed == nil {
		return binding.Receipt{}, contract.ErrUnavailable
	}
	return binding.Receipt{Revision: row.Revision, Replayed: *row.Replayed}, nil
}
