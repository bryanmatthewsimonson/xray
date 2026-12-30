// Standalone NIP-01 reader. No JS runtime, private keys, relay or X-Ray SDK.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

type event struct {
	ID      string     `json:"id"`
	Pubkey  string     `json:"pubkey"`
	Created int64      `json:"created_at"`
	Kind    int        `json:"kind"`
	Tags    [][]string `json:"tags"`
	Content string     `json:"content"`
	Sig     string     `json:"sig"`
}

// encoding/json escapes U+2028/U+2029 even when HTML escaping is off.
// Match escaped backslashes first so literal \u2028 text is preserved.
var escapes = regexp.MustCompile(`\\\\|\\u202[89]`)

func (e event) digest() [32]byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.Encode([]any{0, e.Pubkey, e.Created, e.Kind, e.Tags, e.Content})
	body := bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
	return sha256.Sum256(escapes.ReplaceAllFunc(body, func(b []byte) []byte {
		switch string(b) {
		case `\u2028`:
			return []byte("\u2028")
		case `\u2029`:
			return []byte("\u2029")
		}
		return b
	}))
}

func sha(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

// Extract only the seven exact signed-event fields. In particular, null
// must not decode as an empty string, integer zero or empty tag.
func verify(raw json.RawMessage) (event, bool) {
	var fields map[string]any
	if json.Unmarshal(raw, &fields) != nil {
		return event{}, false
	}
	var e event
	e.ID, _ = fields["id"].(string)
	e.Sig, _ = fields["sig"].(string)
	e.Pubkey, _ = fields["pubkey"].(string)
	body, ok := fields["content"].(string)
	if !ok || len(e.ID) != 64 || len(e.Sig) != 128 || len(e.Pubkey) != 64 ||
		e.Pubkey != strings.ToLower(e.Pubkey) || e.Sig != strings.ToLower(e.Sig) {
		return event{}, false
	}
	e.Content = body
	kind, ok := fields["kind"].(float64)
	if !ok || kind < 0 || kind > 65535 || float64(int(kind)) != kind {
		return event{}, false
	}
	e.Kind = int(kind)
	created, ok := fields["created_at"].(float64)
	if !ok || created < 0 || created > 1<<53-1 || float64(int64(created)) != created {
		return event{}, false
	}
	e.Created = int64(created)
	rows, ok := fields["tags"].([]any)
	if !ok || len(rows) > 1024 {
		return event{}, false
	}
	e.Tags = make([][]string, len(rows))
	for i, row := range rows {
		tag, ok := row.([]any)
		if !ok || len(tag) == 0 {
			return event{}, false
		}
		for _, item := range tag {
			v, ok := item.(string)
			if !ok {
				return event{}, false
			}
			e.Tags[i] = append(e.Tags[i], v)
		}
	}
	hash := e.digest()
	if hex.EncodeToString(hash[:]) != e.ID {
		return event{}, false
	}
	keyBytes, err := hex.DecodeString(e.Pubkey)
	if err != nil {
		return event{}, false
	}
	key, err := schnorr.ParsePubKey(keyBytes)
	if err != nil {
		return event{}, false
	}
	sigBytes, err := hex.DecodeString(e.Sig)
	if err != nil {
		return event{}, false
	}
	sig, err := schnorr.ParseSignature(sigBytes)
	return e, err == nil && sig.Verify(hash[:], key)
}

var (
	header = regexp.MustCompile("(?s)^---\n.*?\n---\n\n?")
	blank  = regexp.MustCompile("\n{3,}")
)

func articleHash(body string) string {
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	for i := range lines {
		lines[i] = strings.TrimRight(lines[i], " \t")
	}
	trimmed := strings.TrimRight(strings.Join(lines, "\n"), " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff")
	return sha(blank.ReplaceAllString(trimmed, "\n\n"))
}
