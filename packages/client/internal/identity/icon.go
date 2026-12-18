package identity

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"io"
	"os"
	"path/filepath"
)

const (
	iconSide       = 128
	maxSourceBytes = 128 << 10
	maxIconBytes   = 16 << 10
)

// LoadIcon strips metadata and palettes from a local square PNG. An empty path
// returns a non-nil empty slice so the next report clears a previously set icon.
func LoadIcon(path string) ([]byte, error) {
	if path == "" {
		return []byte{}, nil
	}
	if !filepath.IsAbs(path) {
		return nil, errors.New("device icon needs an absolute path")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("stat device icon: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() > maxSourceBytes {
		return nil, errors.New("device icon must be a regular file up to 128 KiB")
	}
	file, err := os.Open(path) // #nosec G304 -- only the local administrator supplies this path.
	if err != nil {
		return nil, fmt.Errorf("open device icon: %w", err)
	}
	defer file.Close()
	input, err := io.ReadAll(io.LimitReader(file, maxSourceBytes+1))
	if err != nil || len(input) > maxSourceBytes {
		return nil, errors.New("cannot read bounded device icon")
	}
	// Check the dimensions before allocating an image from a supplied header.
	cfg, err := png.DecodeConfig(bytes.NewReader(input))
	if err != nil || cfg.Width != iconSide || cfg.Height != iconSide {
		return nil, errors.New("expected a 128 by 128 PNG device icon")
	}
	src, err := png.Decode(bytes.NewReader(input))
	if err != nil {
		return nil, fmt.Errorf("decode device icon: %w", err)
	}
	dst := image.NewNRGBA(src.Bounds())
	draw.Draw(dst, dst.Bounds(), src, image.Point{}, draw.Src)
	var out bytes.Buffer
	if err := png.Encode(&out, dst); err != nil {
		return nil, fmt.Errorf("encode device icon: %w", err)
	}
	if out.Len() > maxIconBytes {
		return nil, errors.New("device icon exceeds 16 KiB after encoding")
	}
	return out.Bytes(), nil
}
