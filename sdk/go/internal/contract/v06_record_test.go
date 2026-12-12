package contract

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"testing"
)

func TestV06PortableRecords(t *testing.T) {
	const fixtures = "../../../../contracts/fixtures/"
	read := func(path string, target any) {
		t.Helper()
		raw, err := os.ReadFile(fixtures + path)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, target); err != nil {
			t.Fatal(err)
		}
	}
	var records []struct {
		Name  string
		Value json.RawMessage
		Valid bool
	}
	read("schemas/v06-record.json", &records)
	byName := make(map[string]json.RawMessage)
	for _, item := range records {
		byName[item.Name] = item.Value
		t.Run(item.Name, func(t *testing.T) {
			var expected V06Selection
			if err := json.Unmarshal(item.Value, &expected); err != nil {
				t.Fatal(err)
			}
			record, err := ParseV06Record(item.Value, expected)
			if item.Valid {
				if err != nil || record == nil {
					t.Fatalf("valid record was rejected: %v", err)
				}
				var original, decoded any
				raw, err := json.Marshal(record)
				if err != nil || json.Unmarshal(raw, &decoded) != nil || json.Unmarshal(item.Value, &original) != nil ||
					!reflect.DeepEqual(original, decoded) {
					t.Fatal("typed record does not preserve the valid payload")
				}
			} else if record != nil || !errors.Is(err, ErrInvalidArgument) {
				t.Fatalf("invalid record result: %v", err)
			}
		})
	}

	var cases []struct {
		Name     string
		Record   string
		Raw      string
		Code     Code
		Expected json.RawMessage
		Patch    map[string]json.RawMessage
	}
	read("v06-records.json", &cases)
	for _, item := range cases {
		t.Run(item.Name, func(t *testing.T) {
			baseline, ok := byName[item.Record]
			if !ok {
				t.Fatal("missing baseline fixture")
			}
			var expected V06Selection
			if err := json.Unmarshal(baseline, &expected); err != nil {
				t.Fatal(err)
			}
			if item.Expected != nil {
				// Keep the partial selection overlay shallow, like TypeScript.
				encoded, err := json.Marshal(expected)
				if err != nil {
					t.Fatal(err)
				}
				var merged, patch map[string]json.RawMessage
				if json.Unmarshal(encoded, &merged) != nil || json.Unmarshal(item.Expected, &patch) != nil {
					t.Fatal("invalid expected selection fixture")
				}
				for key, value := range patch {
					merged[key] = value
				}
				encoded, err = json.Marshal(merged)
				if err != nil || json.Unmarshal(encoded, &expected) != nil {
					t.Fatal("invalid merged selection fixture")
				}
			}
			raw := []byte(item.Raw)
			if item.Raw == "" {
				var patched map[string]json.RawMessage
				if json.Unmarshal(baseline, &patched) != nil {
					t.Fatal("invalid baseline fixture")
				}
				for key, value := range item.Patch {
					patched[key] = value
				}
				var err error
				raw, err = json.Marshal(patched)
				if err != nil {
					t.Fatal(err)
				}
			}
			record, err := ParseV06Record(raw, expected)
			if record != nil || !errors.Is(err, NewError(item.Code, "")) {
				t.Fatalf("wanted %s, got %v", item.Code, err)
			}
		})
	}

	t.Run("invalid native UTF-8", func(t *testing.T) {
		value := byName["registered client"]
		var expected V06Selection
		if err := json.Unmarshal(value, &expected); err != nil {
			t.Fatal(err)
		}
		raw := bytes.Replace(value, []byte(`"app"`), []byte{'"', 0xff, '"'}, 1)
		if _, err := ParseV06Record(raw, expected); !errors.Is(err, ErrInvalidArgument) {
			t.Fatal("invalid UTF-8 accepted", err)
		}
	})
}
