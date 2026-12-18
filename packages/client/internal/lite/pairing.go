package lite

import (
	"crypto/sha256"
	"encoding/hex"
)

// PairingCode returns the twelve hex digits an approver compares with the
// pending proof digest. Registration sends both tokens to the Worker,
// which stores their hashes. The command prints only the comparison code.
func PairingCode(proof string) string {
	sum := sha256.Sum256([]byte(proof))
	return hex.EncodeToString(sum[:6])
}
