package main

import (
	"crypto/sha256"
	"fmt"

	"github.com/spf13/cobra"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
)

var pairingCodeCmd = &cobra.Command{
	Use:   "pairing-code",
	Short: "Show the local Mini pairing code during enrollment",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		cfg, err := commandConfig(cmd)
		if err != nil {
			return err
		}
		if !cfg.Mini.Enabled {
			return fmt.Errorf("pairing codes require Mini mode")
		}
		enrollment, err := identity.NewStore(config.RegistrationPath()).LoadEnrollment()
		if err != nil {
			return fmt.Errorf("no pending enrollment: %w", err)
		}
		// The Worker already holds the hash. Never print the registration
		// proof or the separate proposed runtime credential.
		sum := sha256.Sum256([]byte(enrollment.Token))
		_, err = fmt.Fprintf(cmd.OutOrStdout(), "%x\n", sum[:6])
		return err
	},
}

func init() {
	rootCmd.AddCommand(pairingCodeCmd)
}
