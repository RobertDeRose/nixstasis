// Package identity handles device identity detection and management.
package identity

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"strings"
	"time"
)

// GetPrimaryMAC returns the MAC address of the named identity interface. It fails
// if the name is empty, the interface is missing, or it has no MAC; it never falls
// back to another interface. Use ResolveInterface to choose the name.
func GetPrimaryMAC(ifaceName string) (string, error) {
	if ifaceName == "" {
		return "", errors.New("identity interface is not set")
	}

	interfaces, err := listInterfaces()
	if err != nil {
		return "", err
	}

	for _, iface := range interfaces {
		if iface.Name != ifaceName {
			continue
		}
		if len(iface.HardwareAddr) == 0 {
			return "", fmt.Errorf("identity interface %q has no MAC address", ifaceName)
		}
		return iface.HardwareAddr.String(), nil
	}
	return "", fmt.Errorf("identity interface %q not found", ifaceName)
}

// GetPrimaryIP returns the IPv4 address of the primary network interface.
func GetPrimaryIP(ctx context.Context) (string, error) {
	// We can reuse the interface logic or just dial out to see preferred outbound IP
	// Dialing UDP is a common trick to find the outbound IP without sending packets.
	// Use DialContext for compliance
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	var d net.Dialer
	conn, err := d.DialContext(ctx, "udp", "8.8.8.8:80")
	if err != nil {
		// Fallback to interface iteration if no route to internet
		return getIPFromInterfaces()
	}
	defer func() {
		if err := conn.Close(); err != nil {
			slog.Error("failed to close connection", "error", err)
		}
	}()
	localAddr, ok := conn.LocalAddr().(*net.UDPAddr)
	if !ok {
		return "", errors.New("failed to cast local address to UDPAddr")
	}
	return localAddr.IP.String(), nil
}

func getIPFromInterfaces() (string, error) {
	interfaces, err := net.Interfaces()
	if err != nil {
		return "", err
	}

	for _, iface := range interfaces {
		if iface.Flags&net.FlagLoopback != 0 || iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil || ip.IsLoopback() {
				continue
			}
			ip = ip.To4()
			if ip == nil {
				continue // not an ipv4 address
			}
			return ip.String(), nil
		}
	}
	return "", errors.New("no valid IP address found")
}

// GenerateDeviceName returns prefix unchanged, a hyphen, and the lowercase ASCII letters and digits from id.
// It drops all other characters from id.
func GenerateDeviceName(prefix, id string) string {
	var builder strings.Builder
	for _, char := range id {
		switch {
		case char >= '0' && char <= '9':
			builder.WriteRune(char)
		case char >= 'a' && char <= 'z':
			builder.WriteRune(char)
		case char >= 'A' && char <= 'Z':
			builder.WriteRune(char + ('a' - 'A'))
		}
	}

	return prefix + "-" + builder.String()
}
