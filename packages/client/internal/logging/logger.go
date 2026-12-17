// Package logging creates structured loggers for the client and its tools.
package logging

import (
	"io"
	"log/slog"
	"os"
	"strings"
)

// Setup configures the default logger with the specified level and format.
func Setup(level, format string) {
	slog.SetDefault(New(os.Stdout, level, format))
}

// New creates a logger for out without changing the process default.
func New(out io.Writer, level, format string) *slog.Logger {
	opts := &slog.HandlerOptions{Level: parseLevel(level)}
	if strings.EqualFold(format, "json") {
		return slog.New(slog.NewJSONHandler(out, opts))
	}
	return slog.New(slog.NewTextHandler(out, opts))
}

func parseLevel(level string) slog.Level {
	switch strings.ToLower(level) {
	case "debug":
		return slog.LevelDebug
	case "info":
		return slog.LevelInfo
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}
