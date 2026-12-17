package main

import (
	"errors"
	"fmt"

	"github.com/spf13/cobra"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/mini"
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
			return errors.New("pairing codes require Mini mode")
		}
		enrollment, err := identity.NewStore(config.RegistrationPath()).LoadEnrollment()
		if err != nil {
			return fmt.Errorf("no pending enrollment: %w", err)
		}
		_, err = fmt.Fprintln(cmd.OutOrStdout(), mini.PairingCode(enrollment.Token))
		return err
	},
}

func init() {
	rootCmd.AddCommand(pairingCodeCmd)
}
