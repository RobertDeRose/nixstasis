package main

import (
	"errors"
	"fmt"

	"github.com/spf13/cobra"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/lite"
)

var pairingCodeCmd = &cobra.Command{
	Use:   "pairing-code",
	Short: "Show the local Lite pairing code during enrollment",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		cfg, err := commandConfig(cmd)
		if err != nil {
			return err
		}
		if !cfg.Lite.Enabled {
			return errors.New("pairing codes require Lite mode")
		}
		enrollment, err := identity.NewStore(config.RegistrationPath()).LoadEnrollment()
		if err != nil {
			return fmt.Errorf("no pending enrollment: %w", err)
		}
		// A shared path can contain an approved identity or its retry state.
		// A pending device can already have a UUID after its first response.
		if enrollment.Reenrolling || enrollment.ReplacementToken == "" || enrollment.ReplacementToken == enrollment.Token {
			return errors.New("no pending Lite enrollment")
		}
		_, err = fmt.Fprintln(cmd.OutOrStdout(), lite.PairingCode(enrollment.Token))
		return err
	},
}

func init() {
	rootCmd.AddCommand(pairingCodeCmd)
}
