package mini

import (
	"crypto/sha256"
	"encoding/hex"
)

// PairingCode returns the twelve hex digits an approver compares with the
// pending proof digest. The proof and proposed runtime token stay on the device.
func PairingCode(proof string) string {
	sum := sha256.Sum256([]byte(proof))
	return hex.EncodeToString(sum[:6])
}
