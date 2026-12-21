# Client Identity

Works out who the device is, and keeps its registration secrets and runtime credentials safe on disk.

## Owns

- `packages/client/internal/identity/`: identity detection (`detect.go` and `interface.go`), the credential store
  (`store.go`), enrollment state (`enrollment.go`) and local icon preparation (`icon.go`).
- The runtime identity file at `config.IdentityPath()` and the temporary registration state at
  `config.RegistrationPath()`, both owner-only.

## Entry points

- `ResolveMAC` settles which MAC identifies the device. It uses `ResolveInterface` and `DetectServerInterface` to pick
  the network interface, and `GetPrimaryMAC` to read that interface's MAC.
- `GetPrimaryIP` and `GenerateDeviceName` fill in the rest of the device's details.
- `LoadIcon` checks a local PNG and removes metadata for the [Lite dashboard](../operations/lite.md#set-a-device-icon).
- `NewToken` generates the registration proof and the proposed runtime token.
- `Store` loads and saves credentials: `LoadEnrollment` and `SaveEnrollment` for registration state, `Load` and `Save`
  for the UUID and runtime token, and `Remove` to clear state.

## Boundaries

- **Which interface identifies the device:** set `identity.interface` (`NIXSTASIS_IDENTITY_INTERFACE`) to name it. If
  that interface is missing or has no MAC, the client stops with an error; it never falls back to another one. Left
  empty, the client picks the interface that traffic to the server leaves through: it resolves the `api.url` host, or
  the HTTPS proxy when one applies, and opens a UDP socket towards it. That only consults the routing table and sends
  no packets, and it works the same whether the server is on the internet or an intranet.
- **When detection can't finish yet:** until DNS resolves and a route exists, detection retries, starting after one
  second and doubling up to a minute between tries. A server on loopback fails straight away, because no physical
  interface identifies it. An interface without a MAC, such as a VPN tunnel carrying the route to the server, can never
  identify the device; set `identity.interface` on those devices.
- **Saved MAC.** `register` stores the MAC with the initial secrets and later with the approved credentials.
  Retries reuse the saved MAC across route changes. A configured interface overrides it in Full. Lite refuses
  registration if that interface yields a different MAC. Full polling fills in a missing MAC on a saved identity.
- **Registration secrets.** Before the first request the client saves a random proof and a distinct proposed
  runtime token atomically. After approval it saves the UUID and runtime token together and removes the pending
  state. An approved [Lite device](../reference/lite.md#registration) registering again generates a fresh
  proof and proposes its existing runtime token. The `reenrolling` flag distinguishes that proposal
  from a pending device's unapproved token. The pairing command requires a distinct proposal and
  refuses approved identities and re-enrollment records. When both paths name the same file,
  runtime readers reject pending pairs even after a UUID is assigned. During re-enrollment they
  keep using the approved proposal until the atomic identity save clears the retry fields.
  The [packaged units](../operations/client-installation.md#deb-and-rpm-packages) require separate
  files because they check only whether the identity exists.
- **Recovery.** Registration state takes precedence over the identity file. A damaged enrollment stops
  registration. Retries reuse saved secrets to recover the same token after a lost response. If saving the
  identity fails, Full records the new credentials for retry. Lite preserves the original enrollment pair.
- **File format:** identity files are JSON, holding the UUID and the runtime token that approved devices need for
  heartbeats, results, and payloads.
- This package uses only the Go standard library; [Client Transport](client-transport.md) and the `register` and `poll`
  commands depend on it.
