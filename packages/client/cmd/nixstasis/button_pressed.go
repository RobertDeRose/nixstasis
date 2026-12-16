package main

import (
	"context"
	"errors"
	"time"

	"github.com/spf13/cobra"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

var buttonPressedCmd = &cobra.Command{
	Use:   "button-pressed",
	Short: "Report one physical button press from a trusted local Mini handler",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		cfg, err := commandConfig(cmd)
		if err != nil {
			return err
		}
		if !cfg.Mini.Enabled {
			return errors.New("button presses require Mini mode")
		}
		credentials, err := identity.NewStore(config.IdentityPath()).Load()
		if err != nil || credentials.Token == "" {
			return errors.New("button presses require an enrolled device")
		}
		client, err := transport.NewClient(cfg.API)
		if err != nil {
			return err
		}
		client.SetAPIKey(credentials.Token)
		ctx, cancel := context.WithTimeout(cmd.Context(), 5*time.Second)
		defer cancel()
		return client.ButtonPressed(ctx, credentials.UUID)
	},
}

func init() {
	rootCmd.AddCommand(buttonPressedCmd)
}
