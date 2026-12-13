package policy

import (
	"bytes"
	"encoding/json"
	"math"
	"regexp"
	"slices"
	"strconv"
	"time"
	"unicode/utf8"
)

const safeMax int64 = 9007199254740991

type Scalar string

const (
	Boolean   Scalar = "boolean"
	String    Scalar = "string"
	Integer   Scalar = "integer"
	Duration  Scalar = "duration"
	Timestamp Scalar = "timestamp"
)

// ValueType declares either a scalar or a homogeneous set of scalars.
type ValueType struct {
	Scalar Scalar
	SetOf  Scalar
}

func ScalarType(kind Scalar) ValueType { return ValueType{Scalar: kind} }
func SetType(kind Scalar) ValueType    { return ValueType{SetOf: kind} }

func validScalar(value Scalar) bool {
	switch value {
	case Boolean, String, Integer, Duration, Timestamp:
		return true
	default:
		return false
	}
}

func readType(input any) (ValueType, bool) {
	if value, ok := input.(string); ok && validScalar(Scalar(value)) {
		return ScalarType(Scalar(value)), true
	}
	obj, ok := fields(input, []string{"setOf"})
	item, itemOK := obj["setOf"].(string)
	if ok && itemOK && validScalar(Scalar(item)) {
		return SetType(Scalar(item)), true
	}
	return ValueType{}, false
}

func (kind ValueType) author() any {
	if kind.SetOf != "" {
		if kind.Scalar != "" {
			return nil
		}
		return object{"setOf": string(kind.SetOf)}
	}
	return string(kind.Scalar)
}

type object = map[string]any

func fields(value any, required []string, optional ...string) (object, bool) {
	raw, ok := value.(object)
	if !ok || raw == nil {
		return nil, false
	}
	for _, key := range required {
		if _, exists := raw[key]; !exists {
			return nil, false
		}
	}
	for key := range raw {
		if !slices.Contains(required, key) && !slices.Contains(optional, key) {
			return nil, false
		}
	}
	return raw, true
}

func safeInteger(input any) (int64, bool) {
	var value int64
	switch input := input.(type) {
	case int:
		value = int64(input)
	case int8:
		value = int64(input)
	case int16:
		value = int64(input)
	case int32:
		value = int64(input)
	case int64:
		value = input
	case uint:
		return safeInteger(uint64(input))
	case uint8:
		value = int64(input)
	case uint16:
		value = int64(input)
	case uint32:
		value = int64(input)
	case uint64:
		if input > uint64(safeMax) {
			return 0, false
		}
		value = int64(input)
	case float32:
		return safeInteger(float64(input))
	case float64:
		if input < -float64(safeMax) || input > float64(safeMax) || math.Trunc(input) != input {
			return 0, false
		}
		value = int64(input)
	default:
		return 0, false
	}
	return value, value >= -safeMax && value <= safeMax
}

var durationPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)(ms|s|m|h|d)$`)
var units = map[string]int64{"ms": 1, "s": 1000, "m": 60000, "h": 3600000, "d": 86400000}

func readDuration(input any, configuration bool) (int64, bool) {
	if text, ok := input.(string); ok && configuration {
		match := durationPattern.FindStringSubmatch(text)
		if match == nil {
			return 0, false
		}
		number, err := strconv.ParseInt(match[1], 10, 64)
		unit := units[match[2]]
		if err != nil || number > safeMax/unit {
			return 0, false
		}
		return number * unit, true
	}
	value, ok := safeInteger(input)
	return value, ok && value >= 0
}

var timestampPattern = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$`)

const timestampFormat = "2006-01-02T15:04:05.000Z"

func readTimestamp(value any) (int64, bool) {
	text, ok := value.(string)
	if !ok || !timestampPattern.MatchString(text) {
		return 0, false
	}
	parsed, err := time.Parse(time.RFC3339Nano, text)
	return parsed.UnixMilli(), err == nil
}

func scalar(kind Scalar, input any, configuration bool) (any, bool) {
	switch kind {
	case Boolean:
		value, ok := input.(bool)
		return value, ok
	case String:
		value, ok := input.(string)
		return value, ok && utf8.ValidString(value)
	case Integer:
		return safeInteger(input)
	case Duration:
		return readDuration(input, configuration)
	case Timestamp:
		return readTimestamp(input)
	default:
		return nil, false
	}
}

func list[T any](input []T) []any {
	if input == nil {
		return nil
	}
	output := make([]any, len(input))
	for i, item := range input {
		output[i] = item
	}
	return output
}

func collection(input any) []any {
	switch input := input.(type) {
	case []any:
		return input
	case []string:
		return list(input)
	case []bool:
		return list(input)
	case []int:
		return list(input)
	case []int64:
		return list(input)
	case []float64:
		return list(input)
	default:
		return nil
	}
}

func normalize(kind ValueType, input any, configuration bool) (any, bool) {
	if kind.SetOf == "" {
		return scalar(kind.Scalar, input, configuration)
	}
	items := collection(input)
	if items == nil {
		return nil, false
	}
	set := make(map[string]any, len(items))
	keys := make([]string, 0, len(items))
	for _, item := range items {
		value, ok := scalar(kind.SetOf, item, configuration)
		if !ok {
			return nil, false
		}
		key := canonical(value)
		if _, exists := set[key]; !exists {
			keys = append(keys, key)
		}
		set[key] = value
	}
	slices.Sort(keys)
	result := make([]any, len(keys))
	for i, key := range keys {
		result[i] = set[key]
	}
	return result, true
}

func authorValue(kind ValueType, value any) any {
	if kind.Scalar == Timestamp {
		return time.UnixMilli(value.(int64)).UTC().Format(timestampFormat)
	}
	if kind.SetOf == Timestamp {
		input := value.([]any)
		values := make([]any, len(input))
		for i, item := range input {
			values[i] = time.UnixMilli(item.(int64)).UTC().Format(timestampFormat)
		}
		return values
	}
	return value
}

// Canonical values are already validated and contain only JSON primitives.
func canonical(value any) string {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		panic("invalid canonical policy value")
	}
	return buf.String()[:buf.Len()-1]
}
