package identity

import (
	"bytes"
	"crypto/rand"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadIcon(t *testing.T) {
	if v, err := LoadIcon(""); err != nil || v == nil || len(v) != 0 {
		t.Fatal("empty path must explicitly clear the icon")
	}
	file := filepath.Join(t.TempDir(), "device.png")
	write := func(data []byte) {
		t.Helper()
		if err := os.WriteFile(file, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	encode := func(src image.Image) []byte {
		t.Helper()
		var b bytes.Buffer
		if err := png.Encode(&b, src); err != nil {
			t.Fatal(err)
		}
		return b.Bytes()
	}
	src := image.NewPaletted(image.Rect(0, 0, 128, 128), color.Palette{color.Transparent, color.White})
	src.SetColorIndex(1, 2, 1)
	original := encode(src)
	write(append(original, []byte("private metadata")...))
	result, err := LoadIcon(file)
	if err != nil || bytes.Contains(result, []byte("private metadata")) {
		t.Fatalf("sanitizing device icon: %v", err)
	}
	decoded, err := png.Decode(bytes.NewReader(result))
	if err != nil || decoded.Bounds() != src.Bounds() || color.NRGBAModel.Convert(decoded.At(0, 0)) != (color.NRGBA{}) || color.NRGBAModel.Convert(decoded.At(1, 2)) != (color.NRGBA{255, 255, 255, 255}) {
		t.Fatal("lost icon dimensions or transparency")
	}
	for _, path := range []string{"relative.png", filepath.Dir(file), file + ".missing"} {
		if _, err := LoadIcon(path); err == nil {
			t.Errorf("expected rejection for %s", path)
		}
	}
	noise := image.NewNRGBA(src.Bounds())
	_, _ = rand.Read(noise.Pix)
	for name, data := range map[string][]byte{"text": []byte("<svg/>"), "size": encode(image.NewRGBA(image.Rect(0, 0, 128, 64))), "truncated": original[:40], "large source": make([]byte, maxSourceBytes+1), "large output": encode(noise)} {
		write(data)
		if _, err := LoadIcon(file); err == nil {
			t.Errorf("accepted %s", name)
		}
	}
}
