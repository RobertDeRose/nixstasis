package lite

import (
	"encoding/json/jsontext"
	"testing"
)

func TestLocalPolicy(t *testing.T) {
	cfg := localConfig()
	if err := validateLocal(cfg); err != nil {
		t.Fatal(err)
	}
	for _, origin := range []string{"http://localhost:80", "http://localhost.example.test:80", "http://127.0.0.1:0", "http://127.0.0.1", "ssh://127.0.0.1:22", "http://127.0.0.1:80/", "https://[::]:443", "http://127.0.0.1@192.0.2.1:80", "http://127.0.0.1:80?", "http://127.0.0.1:80#x"} {
		if validOrigin(origin) {
			t.Errorf("accepted %q", origin)
		}
	}
	if !validOrigin("https://[::1]:443") {
		t.Error("IPv6 loopback rejected")
	}
	for _, zone := range []string{"", "com", ".example.test", "*.example.test", "example.test.", "example..test"} {
		bad := cfg
		bad.Zone = zone
		if validateLocal(bad) == nil {
			t.Errorf("accepted zone %q", zone)
		}
	}
	cfg.TeamName = "bad.team"
	if validateLocal(cfg) == nil {
		t.Error("accepted invalid team")
	}
	cfg = localConfig()
	cfg.CloudflaredPath = "cloudflared"
	if validateLocal(cfg) == nil {
		t.Error("allowed PATH lookup")
	}
}

func TestIngress(t *testing.T) {
	cfg := localConfig()
	cf := webGrant().Cloudflare
	got, err := ingress(cfg, cf)
	if err != nil {
		t.Fatal(err)
	}
	want := jsontext.Value(`{
		"tunnel":"` + cf.TunnelID + `","credentials-file":"/proc/self/fd/4",
		"warp-routing":{"enabled":false},
		"ingress":[
			{"hostname":"web-ab12.example.test","service":"http://127.0.0.1:9090",
			 "originRequest":{"access":{"required":true,"teamName":"my-team","audTag":["` + cf.AUD + `"]}}},
			{"service":"http_status:404"}
		]}`)
	actual := jsontext.Value(got)
	if want.Canonicalize() != nil || actual.Canonicalize() != nil || string(want) != string(actual) {
		t.Error("ingress did not match pinned web route and deny-all fallback")
	}
}
