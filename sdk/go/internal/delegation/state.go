package delegation

import (
	"encoding/json"
	"reflect"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func decodeState(body []byte, kind, id string, record StateRecord) error {
	if len(body) > 65536 || json.Unmarshal(body, record) != nil {
		return contract.ErrUnavailable
	}
	// Compare parsed structures to reject field aliases, unknown fields, and
	// absent required zero-value fields accepted by encoding/json.
	normalized, err := json.Marshal(record)
	var raw, exact any
	if err != nil || json.Unmarshal(body, &raw) != nil ||
		json.Unmarshal(normalized, &exact) != nil || !reflect.DeepEqual(raw, exact) {
		return contract.ErrUnavailable
	}
	h := record.header()
	if h.Kind != kind || h.ID != id || h.FormatVersion != 1 || !positive(h.Revision) ||
		!positive(h.IssuedAt) || !positive(h.ExpiresAt) || h.ExpiresAt <= h.IssuedAt {
		return contract.ErrUnavailable
	}
	switch record := record.(type) {
	case *GrantRecord:
		if !validClient(record.ClientID, record.Audience) || !validParticipant(record.Grantor) ||
			!validParticipant(record.Recipient) || !validReference(record.Parent) || !validReference(record.IssuerExecution) {
			return contract.ErrUnavailable
		}
		if _, err := targetRefs(record.Targets); err != nil {
			return contract.ErrUnavailable
		}
	case *InstructionRecord:
		if h.Revision != 1 || !validClient(record.ClientID, record.Audience) || !validParticipant(record.Initiator) ||
			!validParticipant(record.Executor) || record.Initiator.Actor.Subject == record.Executor.Actor.Subject ||
			!validTarget(record.Target) || !validReference(record.IssuerExecution) {
			return contract.ErrUnavailable
		}
	case *ExecutionRecord:
		if h.Revision != 1 || !validEvidence(record.Evidence) || record.Evidence.ExecutionID != id ||
			!validParticipant(record.Executor) || record.Executor.Actor != record.Evidence.Executor ||
			!validActor(record.Authority) || (record.Initiator != nil && !validActor(*record.Initiator)) ||
			!validReference(record.Reference) {
			return contract.ErrUnavailable
		}
		if _, err := targetRefs(record.Targets); err != nil {
			return contract.ErrUnavailable
		}
		if record.Evidence.Mode == Instructed &&
			(record.Initiator == nil || record.Initiator.Subject == record.Executor.Actor.Subject ||
				record.Authority != record.Executor.Actor || record.Reference == nil ||
				record.Reference.ID != record.Evidence.AuthorityID || len(record.Targets) != 1) {
			return contract.ErrUnavailable
		}
	default:
		return contract.ErrUnavailable
	}
	return nil
}

func validParticipant(participant Participant) bool {
	return validActor(participant.Actor) && positive(participant.Generation)
}

func validReference(reference *RecordReference) bool {
	return reference == nil || (identifier(reference.ID, 128) && positive(reference.Revision))
}
