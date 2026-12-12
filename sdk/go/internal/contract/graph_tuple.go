package contract

// GraphTuple is the exact, unconditional tuple shared by the managed graph writers.
type GraphTuple struct {
	User     string `json:"user"`
	Relation string `json:"relation"`
	Object   string `json:"object"`
}
