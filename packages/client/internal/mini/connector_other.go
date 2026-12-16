//go:build !linux

package mini

import (
	"context"
	"errors"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

func startConnector(context.Context, config.MiniConfig, transport.CloudflareGrant) (*connector, error) {
	return nil, errors.New("the Mini connector requires Linux")
}
