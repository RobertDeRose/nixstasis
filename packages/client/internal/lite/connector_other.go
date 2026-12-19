//go:build !linux

package lite

import (
	"context"
	"errors"

	"github.com/RobertDeRose/nixstasis/packages/client/internal/config"
	"github.com/RobertDeRose/nixstasis/packages/client/internal/transport"
)

func startConnector(context.Context, config.LiteConfig, transport.CloudflareGrant) (*connector, error) {
	return nil, errors.New("the Lite connector requires Linux")
}
