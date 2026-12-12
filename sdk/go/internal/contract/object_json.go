package contract

import (
	"bytes"
	"encoding/json"
	"strconv"
)

// DecodeObjectJSON validates bounded documents made of nested objects and
// scalar fields. A duplicate member, including escape aliases, is ambiguous.
func DecodeObjectJSON(raw []byte) (map[string]any, error) { return decodeFields(raw, false) }

// DecodeCollectionJSON also accepts arrays inside a strictly decoded object.
func DecodeCollectionJSON(raw []byte) (map[string]any, error) { return decodeFields(raw, true) }

func decodeFields(raw []byte, arrays bool) (map[string]any, error) {
	if len(raw) > 256*1024 || !ValidJSONUnicode(raw) || !json.Valid(raw) {
		return nil, ErrInvalidArgument
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	decoded, err := readObjectToken(decoder, 0, arrays)
	fields, ok := decoded.(map[string]any)
	if err != nil || !ok {
		return nil, ErrInvalidArgument
	}
	return fields, nil
}

// The token stream retains exact numeric spellings and detects duplicate keys
// before ordinary JSON struct decoding can collapse or round them.
func readObjectToken(decoder *json.Decoder, depth int, arrays bool) (any, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, ErrInvalidArgument
	}
	switch token {
	case json.Delim('{'):
		if depth >= 32 {
			return nil, ErrInvalidArgument
		}
		obj := make(map[string]any)
		for decoder.More() {
			key, err := decoder.Token()
			if err != nil {
				return nil, ErrInvalidArgument
			}
			name, ok := key.(string)
			if _, exists := obj[name]; !ok || exists {
				return nil, ErrInvalidArgument
			}
			value, err := readObjectToken(decoder, depth+1, arrays)
			if err != nil {
				return nil, err
			}
			obj[name] = value
		}
		if _, err := decoder.Token(); err != nil {
			return nil, ErrInvalidArgument
		}
		return obj, nil
	case json.Delim('['):
		if !arrays || depth >= 32 {
			return nil, ErrInvalidArgument
		}
		var values []any
		for decoder.More() {
			value, err := readObjectToken(decoder, depth+1, arrays)
			if err != nil {
				return nil, err
			}
			values = append(values, value)
		}
		if _, err := decoder.Token(); err != nil {
			return nil, ErrInvalidArgument
		}
		return values, nil
	}
	if number, ok := token.(json.Number); ok {
		value, err := number.Int64()
		if err != nil || value < -v06SafeInteger || value > v06SafeInteger || strconv.FormatInt(value, 10) != number.String() {
			return nil, ErrInvalidArgument
		}
		return value, nil
	}
	return token, nil
}
