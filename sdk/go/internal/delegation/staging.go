package delegation

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type observation struct {
	Kind     string `json:"kind"`
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
}

type priorRead struct {
	observation
	record StateRecord
}

type pendingWrite struct {
	record           StateRecord
	previousRevision int64
	deadlines        []func() error
}

func (p pendingWrite) checkDeadline() error {
	for _, check := range p.deadlines {
		if check != nil {
			if err := check(); err != nil {
				return err
			}
		}
	}
	return nil
}

type stagedSnapshot struct {
	store    *PostgresStore
	scope    Scope
	observed map[[2]string]priorRead
	writes   []pendingWrite
}

func newStagedSnapshot(store *PostgresStore, scope Scope) *stagedSnapshot {
	return &stagedSnapshot{store: store, scope: scope, observed: make(map[[2]string]priorRead)}
}

func (p *stagedSnapshot) observations() []observation {
	list := make([]observation, 0, len(p.observed))
	for _, prior := range p.observed {
		list = append(list, prior.observation)
	}
	return list
}

func (p *stagedSnapshot) get(ctx context.Context, kind, id string, destination StateRecord) (StateRecord, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	for i := len(p.writes) - 1; i >= 0; i-- {
		record := p.writes[i].record
		h := record.header()
		if h.Kind == kind && h.ID == id {
			return record, nil
		}
	}
	key := [2]string{kind, id}
	if prior, exists := p.observed[key]; exists {
		return prior.record, nil
	}
	var exists bool
	err := p.store.shortRead(ctx, p.scope, func(snapshot postgresSnapshot) error {
		var err error
		exists, err = snapshot.read(ctx, kind, id, destination)
		return err
	})
	if err != nil {
		return nil, err
	}
	ref := observation{Kind: kind, ID: id}
	var record StateRecord
	if exists {
		record = destination
		ref.Revision = record.header().Revision
	}
	p.observed[key] = priorRead{observation: ref, record: record}
	return record, nil
}

func (p *stagedSnapshot) Grant(ctx context.Context, id string) (*GrantRecord, error) {
	record, err := p.get(ctx, "grant", id, &GrantRecord{})
	out, _ := record.(*GrantRecord)
	return out, err
}

func (p *stagedSnapshot) Instruction(ctx context.Context, id string) (*InstructionRecord, error) {
	record, err := p.get(ctx, "instruction", id, &InstructionRecord{})
	out, _ := record.(*InstructionRecord)
	return out, err
}

func (p *stagedSnapshot) Execution(ctx context.Context, id string) (*ExecutionRecord, error) {
	record, err := p.get(ctx, "execution", id, &ExecutionRecord{})
	out, _ := record.(*ExecutionRecord)
	return out, err
}

func (p *stagedSnapshot) Put(ctx context.Context, record StateRecord, previousRevision int64, checkDeadline ...func() error) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	p.writes = append(p.writes, pendingWrite{record: record, previousRevision: previousRevision, deadlines: checkDeadline})
	return nil
}
