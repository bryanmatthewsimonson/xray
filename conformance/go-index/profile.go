package main

import (
	"encoding/json"
	"regexp"
	"strings"
)

func (e event) first(name string) string {
	for _, tag := range e.Tags {
		if len(tag) > 1 && tag[0] == name {
			return tag[1]
		}
	}
	return ""
}

func (e event) has(names ...string) bool {
	for _, name := range names {
		if e.first(name) == "" {
			return false
		}
	}
	return true
}

func (e event) role(name, role string) string {
	for _, tag := range e.Tags {
		if len(tag) > 3 && tag[0] == name && tag[3] == role {
			return tag[1]
		}
	}
	return ""
}

func (e event) labeled(ns string) bool {
	if e.first("L") != ns {
		return false
	}
	for _, t := range e.Tags {
		if len(t) > 2 && t[0] == "l" && t[1] != "" && t[2] == ns {
			return true
		}
	}
	return false
}

func (e event) body(field string) bool {
	var obj map[string]any
	if json.Unmarshal([]byte(e.Content), &obj) != nil {
		return false
	}
	value, ok := obj[field].(string)
	return ok && value != ""
}

var claim = regexp.MustCompile(`^30040:[0-9a-f]{64}:claim_[0-9a-f]+$`)
var claimID = regexp.MustCompile(`^claim_[0-9a-f]{16}$`)
var digest = regexp.MustCompile(`^[0-9a-f]{64}$`)
var entityID = regexp.MustCompile("^entity_[0-9a-f]{8,64}$")
var stance = regexp.MustCompile("^(-?[12]|0)$")

func (e event) validRuling() bool {
	if e.has("p") || !e.has("caveat", "standard") || !e.labeled("xray/adjudication") {
		return false
	}
	switch e.first("proposition-class") {
	case "state-fact", "event-fact", "prediction", "stated-commitment":
	default:
		return false
	}
	switch e.first("l") {
	case "established-true":
		return e.has("evidence-for")
	case "established-false":
		return e.has("evidence-against")
	case "contested":
		return e.has("evidence-for", "evidence-against")
	case "unresolved", "insufficient-evidence":
		return true
	}
	return false
}

func (e event) aggregate() bool {
	var obj map[string]any
	if json.Unmarshal([]byte(e.Content), &obj) != nil || obj == nil {
		return false
	}
	for _, t := range e.Tags {
		if len(t) > 2 && t[0] == "auditor" {
			return e.first("d") == "agg:"+sha(e.first("x") + "|" + t[2] + "|" + e.first("run-at"))[:16]
		}
	}
	return false
}

func (e event) linkShape() string {
	a, b := e.role("a", "source"), e.role("a", "target")
	rel := e.first("relationship")
	if !claim.MatchString(a) || !claim.MatchString(b) || a == b ||
		e.first("d") != "rel:"+sha(a + "|" + b + "|" + rel)[:16] {
		return ""
	}
	switch rel {
	case "duplicates", "contradicts":
		if a > b {
			return ""
		}
	case "depends-on":
		return "dependency"
	case "supports", "updates", "narrative-patch", "recharacterizes", "walks-back":
	default:
		return ""
	}
	return "relationship"
}

var disputeAddress = regexp.MustCompile(`^\d{5}:[0-9a-f]{64}:.+$`)

// Recognize the filing without claiming we have seen its target or
// independently confirmed the evidence.
func (e event) dispute() bool {
	target := e.role("a", "target")
	if !disputeAddress.MatchString(target) || e.first("d") != "dispute:"+sha(target)[:16] {
		return false
	}
	kind := map[string]string{"30040": "claim", "30056": "module_result", "30057": "aggregate_audit",
		"30059": "prediction_resolution", "30063": "verdict", "30064": "integrity_finding"}[target[:5]]
	count := map[string]int{}
	for _, t := range e.Tags {
		key := t[0]
		if key == "a" || key == "e" || key == "p" {
			if len(t) < 4 || (key == "p" && t[3] != "auditor") || (key != "p" && t[3] != "target") {
				continue
			}
		}
		count[key]++
		switch key {
		case "auditor":
			if len(t) < 3 || t[1] != "human" || t[2] != e.Pubkey {
				return false
			}
		case "e", "x":
			if len(t) < 2 || !digest.MatchString(t[1]) {
				return false
			}
		case "evidence":
			if len(t) < 3 || strings.TrimSpace(t[2]) == "" {
				return false
			}
			switch t[1] {
			case "quote", "url", "document_hash", "nostr_event":
			default:
				return false
			}
		}
	}
	status := e.first("status")
	return kind != "" && kind == e.first("target-kind") && count["target-kind"] == 1 &&
		count["a"] == 1 && count["e"] <= 1 && count["x"] <= 1 && count["auditor"] == 1 &&
		count["p"] == 1 && e.role("p", "auditor") == e.Pubkey && count["evidence"] > 0 &&
		count["status"] == 1 && (status == "open" || status == "withdrawn") &&
		strings.TrimSpace(e.Content) != "" && strings.TrimSpace(e.first("contested")) != ""
}

// Conservative recognition for the three drafts, not a general kind filter.
// Return only the signed original. A parsed address is never an endorsement.
func (e event) classify() (int, string) {
	for _, t := range e.Tags {
		if (e.Kind == 30040 && t[0] == "a" && len(t) > 1 && strings.HasPrefix(t[1], "30041:")) ||
			(e.Kind == 30063 && t[0] == "version") {
			return 0, ""
		}
		if len(t) > 1 && t[0] == "t" && (strings.HasPrefix(t[1], "bridge:") ||
			t[1] == "xray-entity-page" || t[1] == "xray-case-brief") {
			return 0, ""
		}
	}
	d, r, x := e.first("d"), e.first("r"), e.first("x")
	switch e.Kind {
	case 30023:
		if r != "" && d == sha(r)[:16] && x == articleHash(header.ReplaceAllString(e.Content, "")) {
			return 1, "capture-article"
		}
	case 30040:
		if claimID.MatchString(d) && r != "" && strings.TrimSpace(e.Content) != "" &&
			e.has("quote") && digest.MatchString(x) {
			return 1, "claim"
		}
	case 30055:
		if shape := e.linkShape(); shape != "" {
			return 1, shape
		}
	case 30071:
		if entityID.MatchString(d) && e.has("name", "entity-type") && e.body("name") {
			return 1, "entity-record"
		}
	case 32126:
		if e.has("account-platform", "account-id") && d == e.first("account-platform")+":"+e.first("account-id") &&
			digest.MatchString(e.role("p", "account")) {
			return 1, "platform-account"
		}
	case 30054:
		if claim.MatchString(e.first("a")) && d == "assess:"+sha(e.first("a"))[:16] &&
			(stance.MatchString(e.first("stance")) || (!e.has("stance") && e.labeled("xray/assessment"))) {
			return 2, "assessment"
		}
	case 30062:
		if strings.HasPrefix(d, "find:") && e.labeled("xray/forensic") && e.has("maneuver-step", "basis") &&
			digest.MatchString(e.role("p", "subject")) && strings.Contains(e.Content, "### Counter-read") {
			return 2, "forensic-finding"
		}
	case 30063:
		ref := e.role("a", "proposition-claim")
		if claim.MatchString(ref) && e.validRuling() &&
			d == "verdict:"+sha(ref + "|" + e.first("proposition-class"))[:16] {
			return 2, "verdict"
		}
	case 30064:
		if strings.HasPrefix(d, "integrity:") && e.labeled("xray/adjudication") &&
			e.has("word", "deed", "standard", "caveat") && digest.MatchString(e.role("p", "subject")) {
			return 2, "integrity-finding"
		}
	case 1985:
		switch {
		case e.labeled("xray/assessment") && claim.MatchString(e.first("a")):
			return 2, "assessment-mirror"
		case e.labeled("xray/forensic") && digest.MatchString(e.first("p")):
			return 2, "forensic-mirror"
		case e.labeled("xray/adjudication") && claim.MatchString(e.first("a")):
			return 2, "verdict-mirror"
		}
	case 30072:
		if strings.HasPrefix(d, "question_") && r != "" && e.body("verbatim") && e.body("canonical_question") {
			return 2, "question"
		}
	case 30073:
		if strings.HasPrefix(d, "quote_") && r != "" && e.body("verbatim") && e.has("attribution-chain") {
			return 2, "quote"
		}
	case 30056:
		var findings map[string]any
		if json.Unmarshal([]byte(e.Content), &findings) != nil {
			return 0, ""
		}
		module, _ := findings["module"].(string)
		if module != "" && digest.MatchString(x) && e.has("module-version", "run-at", "auditor") &&
			d == "mod:"+sha(x + "|" + module + "|" + e.first("module-version") + "|" + e.first("run-at"))[:16] {
			for _, t := range e.Tags {
				if len(t) > 1 && t[0] == "t" && t[1] == module {
					return 3, "module-result"
				}
			}
		}
	case 30057:
		if strings.HasPrefix(d, "agg:") && digest.MatchString(x) && e.has("run-at", "auditor", "a") &&
			e.aggregate() {
			return 3, "aggregate-audit"
		}
	case 30058:
		if strings.HasPrefix(d, "pred:") && digest.MatchString(x) && e.has("prediction-type", "auditor") &&
			strings.TrimSpace(e.Content) != "" {
			return 3, "prediction-entry"
		}
	case 30061:
		if e.dispute() {
			return 3, "audit-dispute"
		}
	case 30059:
		ref := e.role("a", "prediction")
		if strings.HasPrefix(ref, "30058:") && d == "res:"+sha(ref)[:16] &&
			e.has("outcome", "resolved-at", "auditor", "evidence") {
			return 3, "prediction-resolution"
		}
	}
	return 0, ""
}
