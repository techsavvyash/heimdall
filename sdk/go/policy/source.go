package policy

import (
	"bytes"
	"encoding/json"
	"io"
	"regexp"
	"strconv"
	"unicode/utf8"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"go.yaml.in/yaml/v3"
)

const maxSource = 256 * 1024

var (
	jsonStrings    = regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)
	decimalPattern = regexp.MustCompile(`^-?(?:0|[1-9][0-9]*)$`)
	otherNumber    = regexp.MustCompile(`(?i)^[+-]?(?:(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:e[+-]?[\d_]+)?|0[xob][\da-f_]+|\.(?:inf|nan))$`)
	yamlDirective  = regexp.MustCompile(`(?m)^%`)
)

func decimal(lexeme string) (int64, error) {
	value, err := strconv.ParseInt(lexeme, 10, 64)
	if err != nil || value < -safeMax || value > safeMax || strconv.FormatInt(value, 10) != lexeme {
		return 0, contract.ErrInvalidArgument
	}
	return value, nil
}

// encoding/json replaces unpaired surrogate escapes. Check exact string
// lexemes first so two portable names or literal values cannot collapse.
func validEscapes(source []byte) bool {
	for _, text := range jsonStrings.FindAll(source, -1) {
		waitLow := false
		for i := 1; i < len(text)-1; i++ {
			if text[i] != '\\' {
				if waitLow {
					return false
				}
				continue
			}
			i++
			if text[i] != 'u' || i+4 >= len(text)-1 {
				if waitLow {
					return false
				}
				continue
			}
			code, err := strconv.ParseUint(string(text[i+1:i+5]), 16, 16)
			if err != nil {
				return false
			}
			i += 4
			if waitLow != (code >= 0xdc00 && code <= 0xdfff) {
				return false
			}
			waitLow = code >= 0xd800 && code <= 0xdbff
		}
		if waitLow {
			return false
		}
	}
	return true
}

func readJSON(source []byte) (any, error) {
	if len(source) > maxSource || !utf8.Valid(source) || !validEscapes(source) {
		return nil, contract.ErrInvalidArgument
	}
	decoder := json.NewDecoder(bytes.NewReader(source))
	decoder.UseNumber()
	value, err := jsonNode(decoder, 0)
	if err != nil {
		return nil, err
	}
	if _, err = decoder.Token(); err != io.EOF {
		return nil, contract.ErrInvalidArgument
	}
	return value, nil
}

func jsonNode(decoder *json.Decoder, depth int) (any, error) {
	if depth >= 64 {
		return nil, contract.ErrInvalidArgument
	}
	token, err := decoder.Token()
	if err != nil {
		return nil, contract.ErrInvalidArgument
	}
	switch token {
	case json.Delim('{'):
		obj := make(object)
		for decoder.More() {
			key, err := decoder.Token()
			name, ok := key.(string)
			if _, duplicate := obj[name]; err != nil || !ok || duplicate {
				return nil, contract.ErrInvalidArgument
			}
			value, err := jsonNode(decoder, depth+1)
			if err != nil {
				return nil, err
			}
			obj[name] = value
		}
		if _, err := decoder.Token(); err != nil {
			return nil, contract.ErrInvalidArgument
		}
		return obj, nil
	case json.Delim('['):
		values := make([]any, 0)
		for decoder.More() {
			item, err := jsonNode(decoder, depth+1)
			if err != nil {
				return nil, err
			}
			values = append(values, item)
		}
		if _, err := decoder.Token(); err != nil {
			return nil, contract.ErrInvalidArgument
		}
		return values, nil
	}
	if number, ok := token.(json.Number); ok {
		return decimal(number.String())
	}
	return token, nil
}

func yamlScalar(node *yaml.Node) (any, error) {
	if node.Style != 0 {
		return node.Value, nil
	}
	switch node.Value {
	case "true":
		return true, nil
	case "false":
		return false, nil
	case "null", "~", "":
		return nil, nil
	}
	if decimalPattern.MatchString(node.Value) {
		return decimal(node.Value)
	}
	if otherNumber.MatchString(node.Value) {
		return nil, contract.ErrInvalidArgument
	}
	return node.Value, nil
}

func yamlNode(node *yaml.Node, depth int) (any, error) {
	if depth >= 64 || node.Anchor != "" || node.Style&yaml.TaggedStyle != 0 {
		return nil, contract.ErrInvalidArgument
	}
	switch node.Kind {
	case yaml.ScalarNode:
		return yamlScalar(node)
	case yaml.SequenceNode:
		items := make([]any, len(node.Content))
		for i, child := range node.Content {
			item, err := yamlNode(child, depth+1)
			if err != nil {
				return nil, err
			}
			items[i] = item
		}
		return items, nil
	case yaml.MappingNode:
		obj := make(object)
		for i := 0; i < len(node.Content); i += 2 {
			key, err := yamlNode(node.Content[i], depth+1)
			name, ok := key.(string)
			if _, duplicate := obj[name]; err != nil || !ok || name == "<<" || duplicate {
				return nil, contract.ErrInvalidArgument
			}
			item, err := yamlNode(node.Content[i+1], depth+1)
			if err != nil {
				return nil, err
			}
			obj[name] = item
		}
		return obj, nil
	default:
		return nil, contract.ErrInvalidArgument
	}
}

func readYAML(source []byte) (any, error) {
	if len(source) > maxSource || !utf8.Valid(source) || bytes.HasPrefix(source, []byte("\uFEFF")) || yamlDirective.Match(source) {
		return nil, contract.ErrInvalidArgument
	}
	decoder := yaml.NewDecoder(bytes.NewReader(source))
	var document yaml.Node
	if err := decoder.Decode(&document); err != nil || len(document.Content) != 1 {
		return nil, contract.ErrInvalidArgument
	}
	if err := decoder.Decode(&yaml.Node{}); err != io.EOF {
		return nil, contract.ErrInvalidArgument
	}
	return yamlNode(document.Content[0], 0)
}
