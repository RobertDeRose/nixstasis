package lite

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"regexp"
	"strings"
	"testing"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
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
	longZone := strings.Repeat(strings.Repeat("a", 63)+".", 3) + strings.Repeat("b", 20)
	cfg.Zone = longZone
	if err := validateLocal(cfg); err != nil {
		t.Fatal(err)
	}
	for _, zone := range []string{"", longZone + "a", "example.c", "example.42", "com", ".example.test", "*.example.test", "example.test.", "example..test"} {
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

func TestWebRouteValidation(t *testing.T) {
	cfg := localConfig()
	r := config.LiteWebRoute{Path: "/events", Origin: "https://127.0.0.1:443", ServerName: "board.example.test"}
	cfg.WebRoutes = []config.LiteWebRoute{r}
	if err := validateLocal(cfg); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []config.LiteWebRoute{
		{Path: "/", Origin: r.Origin},
		{Path: "/x/../x", Origin: r.Origin},
		{Path: "/events.*", Origin: r.Origin},
		{Path: "/x", Origin: "http://192.0.2.1:8080"},
		{Path: "/x", Origin: r.Origin, ServerName: "*.example.test"},
		{Path: "/x", Origin: "http://127.0.0.1:9090", ServerName: r.ServerName},
		r,
	} {
		cfg.WebRoutes = []config.LiteWebRoute{r, bad}
		if validateLocal(cfg) == nil {
			t.Errorf("accepted invalid route %+v", bad)
		}
	}
}

func TestWebRoutesAreExactAuthenticatedAndWebOnly(t *testing.T) {
	cfg := localConfig()
	r := config.LiteWebRoute{Path: "/events.v1", Origin: "https://127.0.0.1:443", ServerName: "board.example.test"}
	cfg.WebRoutes = []config.LiteWebRoute{r}
	for _, prefix := range []string{"web-", "ssh-", "term-"} {
		cf := webGrant().Cloudflare
		cf.Hostname = prefix + "unit.example.test"
		got, err := ingress(cfg, cf)
		if err != nil {
			t.Fatal(err)
		}
		var data struct {
			Ingress []struct {
				Hostname, Path, Service string
				OriginRequest           struct {
					OriginServerName string
					NoTLSVerify      bool
					Access           struct {
						Required bool
						TeamName string
						AudTag   []string
					}
				}
			}
		}
		if err := json.Unmarshal(got, &data, json.MatchCaseInsensitiveNames(true)); err != nil {
			t.Fatal(err)
		}
		rules := data.Ingress
		if prefix == "web-" {
			if len(rules) != 3 {
				t.Fatal("missing route")
			}
			first := rules[0]
			path := regexp.MustCompile(first.Path)
			if !path.MatchString(r.Path) || path.MatchString("/eventsXv1") || path.MatchString(r.Path+"/other") ||
				first.OriginRequest.OriginServerName != r.ServerName || first.Service != r.Origin {
				t.Error("expected exact HTTPS override with verified server name")
			}
		} else if len(rules) != 2 {
			t.Fatal("web route leaked to SSH")
		}
		if rules[len(rules)-2].Service != cfg.Origin || rules[len(rules)-1].Service != "http_status:404" {
			t.Fatal("lost origin or default denial")
		}
		for _, rule := range rules[:len(rules)-1] {
			a := rule.OriginRequest.Access
			if rule.Hostname != cf.Hostname || rule.OriginRequest.NoTLSVerify || !a.Required || a.TeamName != cf.TeamName || len(a.AudTag) != 1 || a.AudTag[0] != cf.AUD {
				t.Error("origin missing access enforcement")
			}
		}
	}
}
