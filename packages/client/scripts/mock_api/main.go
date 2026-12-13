// Command mock_api provides a lightweight HTTP server for end-to-end testing.
package main

import (
	"context"
	"errors"
	"flag"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/RobertDeRose/nixstasis/packages/client/scripts/mock_api/api"
)

func main() {
	addr := flag.String("addr", ":4000", "listen address")
	remoteAccess := flag.Bool("remote-access", false, "include a mock remote_access_token in poll responses")
	remoteAccessToken := flag.String("remote-access-token", "mock-frps-token", "remote_access_token value returned when --remote-access is set")
	allowUnknown := flag.Bool("allow-unknown", true, "accept polls from unknown devices")
	logDest := flag.String("log", "", "log destination: 'stderr' or file path (default: discard)")
	flag.Parse()

	logCloser := configureLogging(*logDest)
	if logCloser != nil {
		defer logCloser.Close()
	}

	handler := api.NewHandler(api.Config{
		RemoteAccessToken: remoteAccessResponseToken(*remoteAccess, *remoteAccessToken),
		AllowUnknownIDs:   *allowUnknown,
	})

	server := &http.Server{
		Addr:              *addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		errCh <- server.ListenAndServe()
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)

	select {
	case sig := <-sigCh:
		log.Printf("shutdown signal received: %s", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(ctx); err != nil {
			log.Printf("shutdown error: %v", err)
		}
	case err := <-errCh:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("server error: %v", err)
		}
	}
}

func remoteAccessResponseToken(enabled bool, token string) string {
	if !enabled {
		return ""
	}
	return token
}

func configureLogging(destination string) io.Closer {
	switch destination {
	case "":
		log.SetOutput(io.Discard)
		return nil
	case "stderr":
		log.SetOutput(os.Stderr)
		return nil
	default:
		file, err := os.OpenFile(destination, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600) // #nosec G304 -- user-provided log destination for mock server.
		if err != nil {
			log.SetOutput(os.Stderr)
			log.Printf("failed to open log file %s: %v", destination, err)
			return nil
		}
		log.SetOutput(file)
		return file
	}
}
