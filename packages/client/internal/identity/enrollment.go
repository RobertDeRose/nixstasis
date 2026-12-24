package identity

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/durable"
)

// RetryMode identifies which credential remains approved during a retry.
type RetryMode string

const (
	// FullRotation keeps the approved token in Token until exchange.
	FullRotation RetryMode = "full"
	// LiteReenrollment proposes the approved token in ReplacementToken.
	LiteReenrollment RetryMode = "lite"
)

// Enrollment holds credentials durably prepared before a registration request.
// Token authenticates registration. ReplacementToken is the proposed runtime
// token. Retry identifies the approved credential if one already exists.
type Enrollment struct {
	UUID             string    `json:"uuid,omitempty"`
	Token            string    `json:"token"`
	ReplacementToken string    `json:"replacement_token,omitempty"`
	Retry            RetryMode `json:"retry,omitempty"`
	// MACAddress is fixed before the first registration request so retries and
	// restarts never present the proof with a different MAC.
	MACAddress string `json:"mac_address,omitempty"`
}

// Prepare creates a registration pair or reuses a saved one. Lite binds the
// pair to its original MAC and proposes the existing token on re-enrollment.
func (e *Enrollment) Prepare(mac string, liteMode bool) error {
	if liteMode && e.Token != "" && (mac == "" || !strings.EqualFold(mac, e.MACAddress)) {
		return errors.New("use the original device MAC address to retry Lite enrollment")
	}
	if (e.Retry == FullRotation && liteMode) || (e.Retry == LiteReenrollment && !liteMode) {
		return errors.New("registration retry belongs to another mode")
	}
	// Only an existing runtime credential can start a rotation. An initial
	// proposal may already have a UUID while it waits for approval.
	if e.UUID != "" && e.Token != "" && e.ReplacementToken == "" {
		e.Retry = FullRotation
		if liteMode {
			e.Retry = LiteReenrollment
			e.ReplacementToken = e.Token
			e.Token = NewToken()
		}
	}
	e.MACAddress = mac
	if e.Token == "" {
		e.Token = NewToken()
	}
	if e.ReplacementToken == "" {
		e.ReplacementToken = NewToken()
	}
	return nil
}

// Pending reports whether the file holds a proposal awaiting first approval.
// A pending reply can assign a UUID before the runtime token is usable.
func (e Enrollment) Pending() bool {
	return e.Retry == "" && e.ReplacementToken != ""
}

// runtime selects only a previously approved credential from a shared file.
func (e Enrollment) runtime() (Credentials, error) {
	if e.Pending() {
		return Credentials{}, errors.New("device enrollment is pending")
	}
	if err := e.validateRetry(); err != nil {
		return Credentials{}, err
	}
	token := e.Token
	if e.Retry == LiteReenrollment {
		token = e.ReplacementToken
	}
	return normalizeCredentials(Credentials{UUID: e.UUID, Token: token, MACAddress: e.MACAddress})
}

func (e Enrollment) validateRetry() error {
	if e.Retry == "" {
		return nil
	}
	if (e.Retry != FullRotation && e.Retry != LiteReenrollment) || e.UUID == "" || e.Token == "" || e.ReplacementToken == "" {
		return errors.New("invalid registration retry state")
	}
	return nil
}

// NewToken generates a 256-bit, unpadded base64url credential.
func NewToken() string {
	var token [32]byte
	_, _ = rand.Read(token[:]) // crypto/rand.Read always fills the buffer or terminates the process.
	return base64.RawURLEncoding.EncodeToString(token[:])
}

// LoadEnrollment reads a prepared pair or an existing runtime identity.
func (s *Store) LoadEnrollment() (Enrollment, error) {
	data, err := os.ReadFile(s.path) // #nosec G304 -- path is provided by application configuration.
	if errors.Is(err, os.ErrNotExist) {
		return Enrollment{}, ErrNoIdentity
	}
	if err != nil {
		return Enrollment{}, err
	}
	var enrollment Enrollment
	if err := json.Unmarshal(data, &enrollment); err != nil {
		return Enrollment{}, err
	}
	if err := validateEnrollment(enrollment); err != nil {
		return Enrollment{}, err
	}
	return enrollment, nil
}

// SaveEnrollment uses the same atomic, owner-only storage as runtime credentials.
func (s *Store) SaveEnrollment(enrollment Enrollment) error {
	if err := validateEnrollment(enrollment); err != nil {
		return err
	}
	data, err := json.Marshal(enrollment)
	if err != nil {
		return err
	}
	return durable.ReplacePrivate(s.path, data)
}

func validateEnrollment(enrollment Enrollment) error {
	if enrollment.UUID != "" && !uuidPattern.MatchString(enrollment.UUID) {
		return fmt.Errorf("registration file contains invalid UUID %q", enrollment.UUID)
	}
	if enrollment.Token == "" {
		return errors.New("registration file contains no proof")
	}
	return enrollment.validateRetry()
}
