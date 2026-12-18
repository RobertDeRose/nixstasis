package main

import (
	"context"
	"errors"
	"time"

	"github.com/spf13/cobra"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/identity"
)

const buttonTimeout = 5 * time.Second

var buttonPressedCmd = &cobra.Command{
	Use:   "button-pressed",
	Short: "Report one physical button press from a trusted local Lite handler",
	Args:  cobra.NoArgs,
	RunE: func(cmd *cobra.Command, _ []string) error {
		cfg, err := commandConfig(cmd)
		if err != nil {
			return err
		}
		if !cfg.Lite.Enabled {
			return errors.New("button presses require Lite mode")
		}
		client, credentials, err := enrolledClient(cfg, identity.NewStore(config.IdentityPath()))
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(cmd.Context(), buttonTimeout)
		defer cancel()
		return client.ButtonPressed(ctx, credentials.UUID)
	},
}

func init() {
	rootCmd.AddCommand(buttonPressedCmd)
}
