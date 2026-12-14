defmodule Nixstasis.Devices do
  @moduledoc """
  Registers devices, manages their access and groups, and delivers queued commands.
  """

  require Ash.Query
  require Logger
  import Ecto.Query, only: [from: 2]

  alias Ash.Error.Changes.InvalidAttribute
  alias Ash.Error.Invalid
  alias Nixstasis.Devices.Device
  alias Nixstasis.Devices.DeviceGroup
  alias Nixstasis.Devices.DeviceGroupMembership
  alias Nixstasis.Devices.GroupAudit
  alias Nixstasis.Devices.GroupAuthorization
  alias Nixstasis.Devices.PendingCommand
  alias Nixstasis.Devices.RemoteAccess
  alias Nixstasis.Devices.SchemaValidator
  alias Nixstasis.Devices.SshHostKey
  alias Nixstasis.Domain
  alias Nixstasis.Repo
  alias Nixstasis.Utilities

  @remote_access_leases_name __MODULE__.RemoteAccessLeases
  @remote_access_lease_ttl_ms 60 * 60 * 1000
  @default_remote_access_profile "default"
  @remote_access_profile_pattern ~r/^[a-z][a-z0-9._-]{0,63}$/
  @remote_access_profile_version 1

  @default_pending_command_limit 50

  @doc """
  Counts all devices visible to the optional Ash actor.
  """
  def count_all(opts \\ []) do
    Device
    |> Ash.count!(domain: Domain, actor: Keyword.get(opts, :actor))
  end

  @doc """
  Counts devices by online/offline status within the optional Ash actor scope.
  Online is defined as seen within the last 5 minutes.
  """
  def count_by_status(status, opts \\ [])

  def count_by_status(:online, opts) do
    threshold = DateTime.add(DateTime.utc_now(), -5, :minute)

    Device
    |> Ash.Query.filter(last_seen_at >= ^threshold)
    |> Ash.count!(domain: Domain, actor: Keyword.get(opts, :actor))
  end

  def count_by_status(:offline, opts) do
    threshold = DateTime.add(DateTime.utc_now(), -5, :minute)

    Device
    |> Ash.Query.filter(last_seen_at < ^threshold or is_nil(last_seen_at))
    |> Ash.count!(domain: Domain, actor: Keyword.get(opts, :actor))
  end

  @doc """
  Counts devices pending approval within the optional Ash actor scope.
  """
  def count_pending_approvals(opts \\ []) do
    Device
    |> Ash.Query.filter(approval_status == :pending)
    |> Ash.count!(domain: Domain, actor: Keyword.get(opts, :actor))
  end

  @doc """
  Registers a device through the public enrollment boundary.

  A new device accepts a client-prepared registration token whose hash is stored
  in the existing device token slot while approval is pending. Trusted direct
  callers may omit it to request a generated proof; HTTP callers must prepare
  it durably before sending. Only one proof can claim an empty pending slot.
  Re-registration of an existing MAC requires possession of that proof or the
  current runtime token after enrollment has completed.

  Returns `{:ok, device, registration_token}` on success. The plaintext token is
  returned only when newly issued; authenticated re-registration returns `nil`
  in the token slot.
  """
  def register_public_device(attrs) do
    with {:ok, device, registration_token, _api_token} <- register_public_device_with_proof(attrs, false) do
      {:ok, device, registration_token}
    end
  end

  def register_device(attrs) do
    attrs
    |> normalize_registration_attrs()
    |> validate_registration_attrs(:internal)
    |> persist_registered_device()
  end

  defp validate_registration_attrs({:error, _} = error, _scope), do: error

  defp validate_registration_attrs({safe_attrs, schema_def}, scope) do
    case validate_registration_schema(schema_def, scope) do
      :ok -> {:ok, safe_attrs}
      {:error, msg} -> {:error, invalid_registration_schema_error(msg)}
    end
  end

  defp validate_registration_schema(schema_def, :internal) when schema_def in [nil, %{}], do: :ok

  defp validate_registration_schema(schema_def, :public) when schema_def in [nil, %{}],
    do: {:error, "schema must include product"}

  defp validate_registration_schema(schema_def, scope) when scope in [:internal, :public],
    do: SchemaValidator.validate_registration(schema_def, scope)

  defp normalize_registration_attrs(attrs) when is_map(attrs) do
    safe_attrs =
      attrs
      |> put_schema_definition()
      |> put_ipv4_address()
      |> Map.delete("approval_status")
      |> Map.delete(:approval_status)
      |> Map.delete("schema_definition")
      |> Map.delete(:schema_definition)

    {safe_attrs, registration_schema(attrs)}
  end

  defp normalize_registration_attrs(_attrs), do: {%{}, nil}

  defp registration_schema(attrs) when is_map(attrs) do
    attrs["schema_definition"] || attrs[:schema_definition] || attrs["schema"] || attrs[:schema]
  end

  defp registration_schema(_attrs), do: nil

  defp register_public_device_with_proof(attrs, exchange?) when is_map(attrs) do
    registration_token = runtime_param(attrs, :registration_token)
    replacement_token = if exchange?, do: runtime_param(attrs, :replacement_token)

    # Public callers send the schema only as schema_definition; `schema` is the internal attribute name.
    with {:ok, safe_attrs} <-
           attrs
           |> Map.drop(["schema", :schema])
           |> normalize_registration_attrs()
           |> validate_registration_attrs(:public),
         safe_attrs = sanitize_public_registration_attrs(safe_attrs),
         {:ok, existing} <- public_registration_device(safe_attrs) do
      result =
        Repo.transaction(fn ->
          with {:ok, device, proof, api_token, notifications} <-
                 persist_public_registration(existing, safe_attrs, registration_token, replacement_token, exchange?) do
            {device, proof, api_token, notifications}
          else
            {:error, reason} -> Repo.rollback(reason)
          end
        end)

      case result do
        {:ok, {device, proof, api_token, notifications}} ->
          if notifications != nil do
            Ash.Notifier.notify(notifications)
            broadcast_device(:device_registered, device)
          end

          {:ok, device, proof, api_token}

        {:error, _} = error ->
          error
      end
    end
  end

  defp sanitize_public_registration_attrs(attrs) do
    fields = ~w(mac_address product_name account_number ipv4_address last_seen_at schema metadata)a
    Map.take(attrs, fields ++ Enum.map(fields, &Atom.to_string/1))
  end

  defp public_registration_device(attrs) do
    case registration_mac(attrs) do
      nil ->
        {:ok, nil}

      mac ->
        Device
        |> Ash.Query.filter(mac_address == ^mac)
        |> Ash.read_one(domain: Domain)
    end
  end

  defp registration_mac(attrs) do
    case Map.get(attrs, "mac_address") || Map.get(attrs, :mac_address) do
      mac when is_binary(mac) -> Utilities.format_mac_address(mac)
      _ -> nil
    end
  end

  defp persist_public_registration(nil, safe_attrs, token, _replacement, exchange?) do
    with {:ok, registration_token} <- initial_registration_token(token, exchange?),
         {:ok, device, notifications} <- Domain.create_device(safe_attrs, return_notifications?: true),
         {:ok, secured_device} <- claim_registration_token_hash(device.id, hash_registration_token(registration_token)) do
      {:ok, secured_device, registration_token, nil, notifications}
    end
  end

  defp persist_public_registration(
         %Device{approval_status: :pending, api_token_hash: nil} = device,
         safe_attrs,
         token,
         _replacement,
         exchange?
       ) do
    with {:ok, registration_token} <- initial_registration_token(token, exchange?),
         {:ok, secured_device} <-
           claim_registration_token_hash(device.id, hash_registration_token(registration_token)),
         {:ok, updated, notifications} <-
           Domain.update_device(secured_device, safe_attrs, return_notifications?: true) do
      {:ok, updated, registration_token, nil, notifications}
    end
  end

  defp persist_public_registration(%Device{} = device, safe_attrs, token, replacement, exchange?) do
    if completed_registration_exchange?(device, replacement, exchange?) do
      # Possession of the committed replacement recovers a lost response. Do not
      # reapply attributes or rotate credentials on an idempotent retry.
      recover_registration_exchange(device.id, replacement, exchange?)
    else
      with :ok <- authenticate_registration_token(device, token),
           {:ok, api_token} <- registration_api_token(device, token, replacement, exchange?),
           {:ok, secured} <- claim_registration_exchange(device, api_token),
           {:ok, updated, notifications} <- Domain.update_device(secured, safe_attrs, return_notifications?: true) do
        {:ok, updated, nil, api_token, notifications}
      else
        {:error, :forbidden} -> recover_registration_exchange(device.id, replacement, exchange?)
        {:error, _} = error -> error
      end
    end
  end

  defp initial_registration_token(nil, false), do: {:ok, generate_device_token()}

  defp initial_registration_token(token, _exchange?) do
    with :ok <- validate_client_token(token, :registration_token), do: {:ok, token}
  end

  defp registration_api_token(%Device{approval_status: :approved}, token, replacement, true) do
    with :ok <- validate_client_token(replacement, :replacement_token) do
      if replacement == token,
        do:
          {:error,
           Invalid.exception(
             errors: [
               InvalidAttribute.exception(field: :replacement_token, message: "must differ from registration_token")
             ]
           )},
        else: {:ok, replacement}
    end
  end

  defp registration_api_token(_device, _token, _replacement, _exchange?), do: {:ok, nil}

  defp validate_client_token(token, field) do
    if is_binary(token) and byte_size(token) == 43 and Regex.match?(~r/^[A-Za-z0-9_-]{43}$/, token) do
      :ok
    else
      {:error,
       Invalid.exception(
         errors: [
           InvalidAttribute.exception(field: field, message: "must be a 32-byte random base64url token without padding")
         ]
       )}
    end
  end

  defp completed_registration_exchange?(%Device{approval_status: :approved} = device, replacement, true)
       when is_binary(replacement) and replacement != "" do
    authenticate_device(device, replacement) == :ok
  end

  defp completed_registration_exchange?(_device, _replacement, _exchange?), do: false

  defp recover_registration_exchange(id, replacement, exchange?) do
    device = Repo.one(from(device in Device, where: device.id == ^id, lock: "FOR UPDATE"))

    if completed_registration_exchange?(device, replacement, exchange?),
      do: {:ok, device, nil, replacement, nil},
      else: {:error, :forbidden}
  end

  defp claim_registration_exchange(device, api_token) do
    token_hash = if api_token, do: hash_device_token(api_token), else: device.api_token_hash

    {count, _} =
      Repo.update_all(
        from(current in Device,
          where:
            current.id == ^device.id and current.api_token_hash == ^device.api_token_hash and
              current.approval_status == ^device.approval_status
        ),
        set: [api_token_hash: token_hash]
      )

    if count == 1, do: get_device(device.id), else: {:error, :forbidden}
  end

  defp authenticate_registration_token(%Device{api_token_hash: hash}, token)
       when is_binary(hash) and is_binary(token) and token != "" do
    candidate = hash_device_token(token)

    if registration_token_hash_matches?(hash, candidate) or runtime_token_hash_matches?(hash, candidate),
      do: :ok,
      else: {:error, :forbidden}
  end

  defp authenticate_registration_token(%Device{}, _token), do: {:error, :forbidden}

  defp registration_token_hash_matches?("registration:" <> hash, candidate),
    do: secure_token_hash_compare(hash, candidate)

  defp registration_token_hash_matches?(_hash, _candidate), do: false

  defp runtime_token_hash_matches?("registration:" <> _hash, _candidate), do: false
  defp runtime_token_hash_matches?(hash, candidate), do: secure_token_hash_compare(hash, candidate)

  defp secure_token_hash_compare(hash, candidate)
       when is_binary(hash) and byte_size(hash) == byte_size(candidate),
       do: Plug.Crypto.secure_compare(hash, candidate)

  defp secure_token_hash_compare(_hash, _candidate), do: false

  defp persist_registered_device({:ok, safe_attrs}) do
    case Domain.register_device(safe_attrs) do
      {:ok, device} = result ->
        broadcast_device(:device_registered, device)
        result

      result ->
        result
    end
  end

  defp persist_registered_device({:error, _} = error), do: error

  defp invalid_registration_schema_error(message) do
    Invalid.exception(errors: [InvalidAttribute.exception(field: :schema_definition, message: message)])
  end

  defp put_schema_definition(attrs) do
    schema_def = attrs["schema_definition"] || attrs[:schema_definition]

    if is_map(schema_def) and map_size(schema_def) > 0 do
      Map.put(attrs, "schema", schema_def)
    else
      attrs
    end
  end

  defp put_ipv4_address(attrs) do
    direct_ipv4 = attrs["ipv4_address"] || attrs[:ipv4_address]
    metadata = attrs["metadata"] || attrs[:metadata] || %{}

    metadata_ipv4 =
      if is_map(metadata), do: metadata["ip_address"] || metadata[:ip_address], else: nil

    case Device.normalize_filter_value(direct_ipv4 || metadata_ipv4) do
      nil -> attrs
      ipv4_address -> Map.put(attrs, "ipv4_address", ipv4_address)
    end
  end

  def update_last_seen(%Device{} = device) do
    case Domain.update_device(device, %{last_seen_at: DateTime.utc_now()}) do
      {:ok, device} = result ->
        broadcast_device(:device_last_seen_updated, device)
        result

      result ->
        result
    end
  end

  @doc false
  def record_ssh_host_key(%Device{} = device, value) when value in [nil, ""], do: {:ok, device}

  def record_ssh_host_key(%Device{} = device, value) do
    with {:ok, normalized} <- SshHostKey.normalize(value) do
      cond do
        blank_string?(device.ssh_host_key) ->
          persist_ssh_host_key_state(device, %{
            ssh_host_key: normalized,
            ssh_host_key_pending: nil,
            ssh_host_key_trusted_at: DateTime.utc_now(),
            ssh_host_key_trusted_by: "device-heartbeat:#{device.id}",
            ssh_host_key_previous_fingerprint: nil
          })

        device.ssh_host_key == normalized ->
          if blank_string?(device.ssh_host_key_pending) do
            {:ok, device}
          else
            persist_ssh_host_key_state(device, %{ssh_host_key_pending: nil})
          end

        device.ssh_host_key_pending == normalized ->
          {:ok, device}

        true ->
          Logger.warning(
            "SSH host key change detected",
            device_id: device.id,
            trusted_fingerprint: ssh_host_key_fingerprint(device.ssh_host_key),
            pending_fingerprint: ssh_host_key_fingerprint(normalized)
          )

          persist_ssh_host_key_state(device, %{ssh_host_key_pending: normalized})
      end
    end
  end

  @doc false
  def accept_pending_ssh_host_key(%Device{} = device, actor_id, reviewed_fingerprint) when is_binary(actor_id) do
    actor_id = String.trim(actor_id)

    cond do
      actor_id == "" ->
        {:error, :missing_actor}

      blank_string?(device.ssh_host_key_pending) ->
        {:error, :no_pending_ssh_host_key}

      not is_binary(reviewed_fingerprint) or
          reviewed_fingerprint != ssh_host_key_fingerprint(device.ssh_host_key_pending) ->
        {:error, :ssh_host_key_changed}

      true ->
        previous_fingerprint = ssh_host_key_fingerprint(device.ssh_host_key)
        pending_fingerprint = ssh_host_key_fingerprint(device.ssh_host_key_pending)

        case persist_ssh_host_key_state(device, %{
               ssh_host_key: device.ssh_host_key_pending,
               ssh_host_key_pending: nil,
               ssh_host_key_trusted_at: DateTime.utc_now(),
               ssh_host_key_trusted_by: actor_id,
               ssh_host_key_previous_fingerprint: previous_fingerprint
             }) do
          {:ok, _updated} = result ->
            Logger.warning(
              "SSH host key recovery accepted",
              device_id: device.id,
              actor_id: actor_id,
              previous_fingerprint: previous_fingerprint,
              trusted_fingerprint: pending_fingerprint
            )

            result

          error ->
            error
        end
    end
  end

  def accept_pending_ssh_host_key(%Device{}, _actor_id, _reviewed_fingerprint), do: {:error, :missing_actor}

  @doc false
  def ssh_host_key_fingerprint(value) when is_binary(value) do
    case SshHostKey.fingerprint(value) do
      {:ok, fingerprint} -> fingerprint
      {:error, _reason} -> nil
    end
  end

  def ssh_host_key_fingerprint(_value), do: nil

  @doc false
  def ssh_host_key_trusted?(%Device{ssh_host_key: value}), do: not blank_string?(value)

  @doc false
  def ssh_host_key_pending?(%Device{ssh_host_key_pending: value}), do: not blank_string?(value)

  defp persist_ssh_host_key_state(%Device{} = device, attrs) do
    result =
      Repo.transaction(fn ->
        current = Repo.one(from(current in Device, where: current.id == ^device.id, lock: "FOR UPDATE"))

        fields = [
          :ssh_host_key,
          :ssh_host_key_pending,
          :ssh_host_key_trusted_at,
          :ssh_host_key_trusted_by,
          :ssh_host_key_previous_fingerprint
        ]

        if is_nil(current) or Map.take(current, fields) != Map.take(device, fields) do
          Repo.rollback(:ssh_host_key_changed)
        end

        case Domain.update_device_ssh_host_key_state(current, attrs, return_notifications?: true) do
          {:ok, updated, notifications} -> {updated, notifications}
          {:error, reason} -> Repo.rollback(reason)
        end
      end)

    case result do
      {:ok, {updated, notifications}} ->
        Ash.Notifier.notify(notifications)
        broadcast_device(:device_updated, updated)
        {:ok, updated}

      error ->
        error
    end
  end

  defp blank_string?(value), do: not (is_binary(value) and String.trim(value) != "")

  @doc """
  Lists pending devices.
  """
  def list_pending_devices do
    Device
    |> Ash.Query.filter(approval_status == :pending)
    |> Ash.read!(domain: Domain)
  end

  @doc """
  Approves a device.
  """
  def approve_device(%Device{} = device) do
    case Domain.update_device(device, %{approval_status: :approved}) do
      {:ok, approved} = result ->
        broadcast_device(:device_approval_status_changed, approved)
        result

      result ->
        result
    end
  end

  def issue_device_token(%Device{approval_status: :approved} = device) do
    token = generate_device_token()

    case update_device_token_hash(device.id, hash_device_token(token)) do
      {:ok, updated_device} -> {:ok, updated_device, token}
      {:error, reason} -> {:error, reason}
    end
  end

  def issue_device_token(%Device{}), do: {:error, :device_not_approved}

  def authenticate_device(%Device{approval_status: :approved, api_token_hash: hash}, token)
      when is_binary(hash) and is_binary(token) do
    candidate = hash_device_token(token)

    if runtime_token_hash_matches?(hash, candidate) do
      :ok
    else
      {:error, :invalid_token}
    end
  end

  def authenticate_device(%Device{approval_status: status}, _token) when status != :approved,
    do: {:error, :device_not_approved}

  def authenticate_device(%Device{approval_status: :approved, api_token_hash: nil}, _token),
    do: {:error, :missing_token}

  def authenticate_device(%Device{}, _token), do: {:error, :missing_token}

  @doc """
  Returns the list of devices.

  ## Options
    * `:sort_by` - The field to sort by. Defaults to `:inserted_at`.
    * `:sort_order` - The sort order, `:asc` or `:desc`. Defaults to `:desc`.
    * `:filter` - A map of filters (e.g., `%{approval_status: :pending}`).
    * `:search` - A search string for product_name, mac_address, account_number, or ipv4_address.
    * `:authorized_device_ids` - An optional device-ID scope applied in the query.
    * `:actor` - A trusted Ash actor whose read policies further restrict visible devices.
    * `:limit` - Optional SQL row limit.
    * `:select` - Optional list of fields to select for narrow projections.
    * `:load_device_groups?` - Whether to preload group summaries. Defaults to `false`.
  """
  def list_devices(opts \\ []) do
    sort_by = Keyword.get(opts, :sort_by, :inserted_at)
    sort_order = Keyword.get(opts, :sort_order, :desc)
    filter = Keyword.get(opts, :filter, %{})
    search = Keyword.get(opts, :search)
    authorized_device_ids = Keyword.get(opts, :authorized_device_ids)
    load_device_groups? = Keyword.get(opts, :load_device_groups?, false)
    limit = Keyword.get(opts, :limit)
    select = Keyword.get(opts, :select)

    sort_fields =
      if sort_by == :product_name,
        do: [{:product_name, sort_order}, {:mac_address, :asc}, {:id, :asc}],
        else: [{sort_by, sort_order}]

    Device
    |> filter_by_authorized_device_ids(authorized_device_ids)
    |> filter_by_group(filter_value(filter, :group_id))
    |> filter_by_approval_status(filter_value(filter, :approval_status))
    |> filter_by_connectivity_status(filter_value(filter, :connectivity_status))
    |> filter_by_product(filter_value(filter, :product))
    |> filter_by_account_number(filter_value(filter, :account_number))
    |> filter_by_ipv4_address(filter_value(filter, :ipv4_address))
    |> search_devices(search)
    |> Ash.Query.sort(sort_fields)
    |> maybe_limit(limit)
    |> maybe_select(select)
    |> maybe_load_device_groups(load_device_groups?)
    |> Ash.read!(domain: Domain, actor: Keyword.get(opts, :actor))
  end

  @doc """
  Returns the generated device-runtime list contract.

  The action keeps filter normalization and the compatibility response fields in
  the Devices context so generated and `/api/v1` transports use the same boundary.
  `params` contains optional approval, connectivity, product, account, and IPv4
  filters. Returns a map containing shaped `data` rows and `meta.active_filters`.
  Pass a trusted Ash actor through `opts[:actor]` to enforce Device read policies
  in the nested query; request filter values do not supply authorization.
  """
  def runtime_list(params \\ %{}, opts \\ []) when is_map(params) and is_list(opts) do
    filter = %{
      approval_status: runtime_param(params, :approval_status),
      connectivity_status: runtime_param(params, :connectivity_status),
      product: runtime_param(params, :product),
      account_number: runtime_param(params, :account_number),
      ipv4_address: runtime_param(params, :ipv4_address)
    }

    %{
      data:
        list_devices(
          filter: filter,
          actor: Keyword.get(opts, :actor),
          authorized_device_ids: Keyword.get(opts, :authorized_device_ids)
        )
        |> Enum.map(&runtime_list_device_data/1),
      meta: %{active_filters: runtime_active_filters(params)}
    }
  end

  @doc """
  Runs public registration for the generated device-runtime action.

  New clients must durably prepare and supply a registration token. Approved
  re-registration atomically exchanges that proof for a client-prepared
  replacement token. Retries bearing the committed replacement return it
  without further mutation, while superseded proofs cannot rotate it again.
  """
  def register_runtime_device(attrs) when is_map(attrs) do
    with {:ok, device, registration_token, api_token} <- register_public_device_with_proof(attrs, true) do
      {:ok, %{data: runtime_device_data(device, api_token, registration_token)}}
    end
  end

  def runtime_device_data(%Device{} = device, api_token \\ nil, registration_token \\ nil) do
    data = %{
      id: device.id,
      mac_address: device.mac_address,
      product_name: device.product_name,
      account_number: device.account_number,
      approval_status: device.approval_status,
      last_seen_at: device.last_seen_at,
      schema: device.schema,
      metadata: device.metadata,
      remote_access_requested: device.remote_access_requested,
      remote_access_profile: device.remote_access_profile || @default_remote_access_profile
    }

    data
    |> maybe_put_runtime_secret(:api_token, api_token)
    |> maybe_put_runtime_secret(:registration_token, registration_token)
  end

  defp runtime_list_device_data(%Device{} = device) do
    device
    |> runtime_device_data()
    |> Map.delete(:remote_access_requested)
  end

  @doc "Returns active groups visible within the trusted device scope."
  def list_device_groups(%GroupAuthorization{} = authorization, opts \\ []) do
    include_archived? =
      Keyword.get(opts, :include_archived?, false) and global_group_visibility?(authorization)

    if global_group_visibility?(authorization) do
      list_global_group_rows(include_archived?)
    else
      list_scoped_group_rows(authorization.authorized_device_ids, include_archived?)
    end
  end

  @doc "Returns visible device IDs belonging to a group."
  def list_group_memberships(group_id, %GroupAuthorization{} = authorization) do
    case Ecto.UUID.cast(group_id) do
      {:ok, group_id} ->
        group_id
        |> membership_device_ids(authorization.authorized_device_ids)
        |> Enum.sort()

      :error ->
        []
    end
  end

  @doc "Creates group metadata for an unscoped device manager."
  def create_device_group(attrs, %GroupAuthorization{} = authorization) when is_map(attrs) do
    result =
      with :ok <- authorize_group_metadata(authorization) do
        run_group_transaction(fn -> Domain.create_device_group(metadata_attrs(attrs), return_notifications?: true) end)
      end

    publish_metadata_result(result, :create, authorization)
  end

  @doc "Updates group metadata for an unscoped device manager."
  def update_device_group(group_id, attrs, %GroupAuthorization{} = authorization) when is_map(attrs) do
    group_id
    |> mutate_group(authorization, fn group ->
      Domain.update_device_group(group, metadata_attrs(attrs), return_notifications?: true)
    end)
    |> publish_metadata_result(:update, authorization)
  end

  @doc "Archives a group while preserving memberships."
  def archive_device_group(group_id, %GroupAuthorization{} = authorization) do
    group_id
    |> mutate_group(authorization, fn group ->
      if group.archived_at do
        {:error, :group_archived}
      else
        Domain.update_device_group(group, %{archived_at: DateTime.utc_now()}, return_notifications?: true)
      end
    end)
    |> publish_metadata_result(:archive, authorization)
  end

  @doc "Restores an archived group."
  def restore_device_group(group_id, %GroupAuthorization{} = authorization) do
    group_id
    |> mutate_group(authorization, fn group ->
      if group.archived_at do
        Domain.update_device_group(group, %{archived_at: nil}, return_notifications?: true)
      else
        {:error, :group_not_archived}
      end
    end)
    |> publish_metadata_result(:restore, authorization)
  end

  @doc "Permanently deletes an archived empty group."
  def permanently_delete_device_group(group_id, %GroupAuthorization{} = authorization) do
    group_id
    |> mutate_group(authorization, &delete_archived_group/1)
    |> publish_delete_result(group_id, authorization)
  end

  @doc "Adds authorized devices to an active group as one transaction."
  def add_devices_to_group(group_id, device_ids, %GroupAuthorization{} = authorization) do
    :add
    |> mutate_group_memberships(group_id, device_ids, authorization)
    |> publish_membership_result(:membership_add, authorization)
  end

  @doc "Removes authorized devices from an active group as one transaction."
  def remove_devices_from_group(group_id, device_ids, %GroupAuthorization{} = authorization) do
    :remove
    |> mutate_group_memberships(group_id, device_ids, authorization)
    |> publish_membership_result(:membership_remove, authorization)
  end

  @doc """
  Check if a device has an unexpired remote-access authorization by MAC address.
  """
  def requesting_remote_access?(mac) do
    case Domain.get_device_by_mac(mac) do
      {:ok, nil} -> false
      {:ok, device} -> remote_access_active?(device)
      {:error, _} -> false
    end
  end

  @doc false
  def remote_access_active?(%{id: device_id}) do
    not is_nil(RemoteAccess.selected(device_id))
  end

  def remote_access_active?(_device), do: false

  @doc """
  Normalizes approval status filters to known status atoms.
  """
  def normalize_approval_status_filter(status) when status in [:pending, :approved, :rejected], do: status

  def normalize_approval_status_filter(status) when is_binary(status) do
    case String.trim(status) do
      "pending" -> :pending
      "approved" -> :approved
      "rejected" -> :rejected
      _ -> nil
    end
  end

  def normalize_approval_status_filter(_), do: nil

  @doc """
  Normalizes connectivity filters to `:online` or `:offline`.
  """
  def normalize_connectivity_status_filter(status) when status in [:online, :offline], do: status

  def normalize_connectivity_status_filter(status) when is_binary(status) do
    case String.trim(status) do
      "online" -> :online
      "offline" -> :offline
      _ -> nil
    end
  end

  def normalize_connectivity_status_filter(_), do: nil

  defp maybe_put_runtime_secret(data, _key, nil), do: data
  defp maybe_put_runtime_secret(data, _key, ""), do: data
  defp maybe_put_runtime_secret(data, key, value), do: Map.put(data, key, value)

  defp runtime_active_filters(params) do
    %{
      "approval_status" =>
        params
        |> runtime_param(:approval_status)
        |> normalize_approval_status_filter()
        |> normalize_runtime_atom(),
      "connectivity_status" =>
        params
        |> runtime_param(:connectivity_status)
        |> normalize_connectivity_status_filter()
        |> normalize_runtime_atom(),
      "product" => runtime_param(params, :product) |> Device.normalize_filter_value(),
      "account_number" => runtime_param(params, :account_number) |> Device.normalize_filter_value(),
      "ipv4_address" => runtime_param(params, :ipv4_address) |> Device.normalize_filter_value()
    }
    |> Enum.reject(fn {_key, value} -> is_nil(value) end)
    |> Map.new()
  end

  defp runtime_param(params, key) do
    Map.get(params, Atom.to_string(key)) || Map.get(params, key)
  end

  defp normalize_runtime_atom(nil), do: nil
  defp normalize_runtime_atom(value) when is_atom(value), do: Atom.to_string(value)

  defp maybe_select(query, nil), do: query
  defp maybe_select(query, fields) when is_list(fields), do: Ash.Query.select(query, fields)
  defp maybe_select(query, _fields), do: query

  defp maybe_limit(query, nil), do: query
  defp maybe_limit(query, limit) when is_integer(limit) and limit > 0, do: Ash.Query.limit(query, limit)
  defp maybe_limit(query, _limit), do: query

  defp maybe_load_device_groups(query, true), do: Ash.Query.load(query, :device_groups)
  defp maybe_load_device_groups(query, false), do: query

  defp filter_by_authorized_device_ids(query, nil), do: query

  defp filter_by_authorized_device_ids(query, %MapSet{} = ids) do
    Ash.Query.filter(query, id in ^MapSet.to_list(ids))
  end

  defp filter_by_authorized_device_ids(query, ids) when is_list(ids) do
    Ash.Query.filter(query, id in ^ids)
  end

  defp filter_by_authorized_device_ids(query, _ids), do: Ash.Query.filter(query, false)

  defp filter_by_group(query, nil), do: query

  defp filter_by_group(query, group_id) do
    case Ecto.UUID.cast(group_id) do
      {:ok, group_id} ->
        Ash.Query.filter(
          query,
          exists(device_group_memberships, group_id == ^group_id and is_nil(group.archived_at))
        )

      :error ->
        Ash.Query.filter(query, false)
    end
  end

  defp filter_by_approval_status(query, nil), do: query

  defp filter_by_approval_status(query, status) do
    case normalize_approval_status_filter(status) do
      nil -> query
      normalized_status -> Ash.Query.filter(query, approval_status == ^normalized_status)
    end
  end

  defp filter_by_connectivity_status(query, nil), do: query

  defp filter_by_connectivity_status(query, status) do
    threshold = DateTime.add(DateTime.utc_now(), -5, :minute)

    case normalize_connectivity_status_filter(status) do
      nil -> query
      :online -> Ash.Query.filter(query, last_seen_at >= ^threshold)
      :offline -> Ash.Query.filter(query, last_seen_at < ^threshold or is_nil(last_seen_at))
    end
  end

  defp filter_by_product(query, nil), do: query

  defp filter_by_product(query, product) do
    case Device.normalize_filter_value(product) do
      nil -> query
      value -> Ash.Query.filter(query, product_name == ^value)
    end
  end

  defp filter_by_account_number(query, nil), do: query

  defp filter_by_account_number(query, account_number) do
    case Device.normalize_filter_value(account_number) do
      nil -> query
      value -> Ash.Query.filter(query, account_number == ^value)
    end
  end

  defp filter_by_ipv4_address(query, nil), do: query

  defp filter_by_ipv4_address(query, ipv4_address) do
    case Device.normalize_filter_value(ipv4_address) do
      nil -> query
      value -> Ash.Query.filter(query, ipv4_address == ^value)
    end
  end

  defp search_devices(query, nil), do: query

  defp search_devices(query, term) do
    term = String.trim(to_string(term))

    if term == "" do
      query
    else
      Ash.Query.filter(
        query,
        contains(mac_address, ^term) or contains(account_number, ^term) or
          contains(ipv4_address, ^term) or contains(product_name, ^term)
      )
    end
  end

  @doc "Lists distinct schema references without materializing every device."
  def list_schema_references do
    schema_reference_query()
    |> Repo.all()
  end

  @doc "Lists at most `limit` distinct schema references."
  def list_schema_references(limit) when is_integer(limit) and limit > 0 do
    schema_reference_query()
    |> Ecto.Query.limit(^limit)
    |> Repo.all()
  end

  defp schema_reference_query do
    from(d in "devices",
      where:
        not is_nil(d.product_name) and d.product_name != "" and
          fragment("? <> '{}'::jsonb", d.schema),
      distinct: true,
      select: %{
        schema_id: d.product_name,
        schema_version: fragment("COALESCE(NULLIF(?->>'version', ''), 'v1')", d.schema),
        product_name: d.product_name,
        readable: true
      },
      order_by: [
        asc: d.product_name,
        asc: fragment("COALESCE(NULLIF(?->>'version', ''), 'v1')", d.schema)
      ]
    )
  end

  @doc "Lists one canonical schema row per product/version for the requested products."
  def list_canonical_schema_definitions(product_names) when is_list(product_names) do
    %{rows: rows} =
      Repo.query!(
        """
        WITH distinct_definitions AS (
          SELECT DISTINCT
            d.product_name AS schema_id,
            COALESCE(NULLIF(d.schema->>'version', ''), 'v1') AS schema_version,
            d.schema
          FROM devices AS d
          WHERE d.product_name IS NOT NULL
            AND d.product_name <> ''
            AND d.schema <> '{}'::jsonb
            AND d.product_name = ANY($1::text[])
        ), ranked_definitions AS (
          SELECT
            schema_id,
            schema_version,
            schema,
            COUNT(*) OVER (PARTITION BY schema_id, schema_version) AS definition_count,
            ROW_NUMBER() OVER (
              PARTITION BY schema_id, schema_version
              ORDER BY schema::text
            ) AS definition_rank
          FROM distinct_definitions
        )
        SELECT schema_id, schema_version, schema, definition_count > 1 AS conflict
        FROM ranked_definitions
        WHERE definition_rank = 1
        ORDER BY schema_id, schema_version
        """,
        [product_names]
      )

    Enum.map(rows, fn [schema_id, schema_version, schema, conflict?] ->
      %{
        schema_id: schema_id,
        schema_version: schema_version,
        schema: schema,
        conflict?: conflict?
      }
    end)
  end

  @doc "Returns the canonical schema for a product/version pair or a typed availability error."
  def get_schema_definition(schema_id, schema_version)
      when is_binary(schema_id) and is_binary(schema_version) do
    schemas =
      from(d in "devices",
        where: d.product_name == ^schema_id,
        where: fragment("COALESCE(NULLIF(?->>'version', ''), 'v1') = ?", d.schema, ^schema_version),
        where: fragment("? <> '{}'::jsonb", d.schema),
        distinct: true,
        limit: 2,
        select: d.schema
      )
      |> Repo.all()

    case schemas do
      [] -> {:error, :not_found}
      [schema | remaining] -> canonical_schema_result(schema, remaining)
    end
  end

  def get_schema_definition(_, _), do: {:error, :invalid}

  defp canonical_schema_result(schema, remaining) do
    if Enum.all?(remaining, &(&1 == schema)) do
      {:ok, schema}
    else
      {:error, :conflict}
    end
  end

  @doc """
  Approves multiple devices by ID.
  """
  def approve_devices([]), do: {:error, :no_devices_selected}

  def approve_devices(ids) when is_list(ids) do
    case Repo.transaction(fn ->
           result =
             Device
             |> Ash.Query.filter(id in ^ids and approval_status == :pending)
             |> Ash.bulk_update!(:update, %{approval_status: :approved}, domain: Domain, strategy: :stream)

           {result, list_devices_by_ids(ids)}
         end) do
      {:ok, {result, devices}} ->
        Enum.each(devices, &broadcast_device(:device_approval_status_changed, &1))
        result

      {:error, reason} ->
        {:error, reason}
    end
  rescue
    error -> {:error, error}
  end

  @doc """
  Rejects multiple devices by ID.
  """
  def reject_devices([]), do: {:error, :no_devices_selected}

  def reject_devices(ids) when is_list(ids) do
    case Repo.transaction(fn ->
           result =
             Device
             |> Ash.Query.filter(id in ^ids and approval_status == :pending)
             |> Ash.bulk_update!(:update, %{approval_status: :rejected}, domain: Domain, strategy: :stream)

           {result, list_devices_by_ids(ids)}
         end) do
      {:ok, {result, devices}} ->
        Enum.each(devices, &broadcast_device(:device_approval_status_changed, &1))
        result

      {:error, reason} ->
        {:error, reason}
    end
  rescue
    error -> {:error, error}
  end

  @doc """
  Sets the remote-access state and optionally selects a named profile.

  Enabling creates a durable one-hour direct lease. Disabling explicitly revokes
  every lease for the device. Delivery/session cleanup must instead close its
  individual lease, so it cannot revoke another owner's authorization.
  """
  def set_remote_access(%Device{} = device, requested?, profile \\ nil) do
    with {:ok, normalized_profile} <-
           normalize_remote_access_profile(profile || device.remote_access_default_profile),
         {:ok, device} <-
           if(is_nil(profile), do: {:ok, device}, else: set_remote_access_profile(device, normalized_profile)) do
      if requested? do
        case open_remote_access_lease(device, owner: nil, profile: normalized_profile) do
          {:ok, updated, _ref} -> {:ok, updated}
          error -> error
        end
      else
        GenServer.call(@remote_access_leases_name, {:close_remote_access_device, device.id})
      end
    end
  end

  @doc "Sets the named client-owned remote-access profile without opening access."
  def set_remote_access_profile(%Device{} = device, profile) do
    with {:ok, normalized_profile} <- normalize_remote_access_profile(profile),
         {:ok, updated} <- Domain.update_device(device, %{remote_access_profile: normalized_profile}) do
      broadcast_device(:device_remote_access_changed, updated)
      {:ok, updated}
    end
  end

  @doc false
  def remote_access_profile_data(%Device{} = device) do
    %{
      name: device.remote_access_profile || @default_remote_access_profile,
      version: @remote_access_profile_version
    }
  end

  @doc false
  def normalize_remote_access_profile(nil), do: {:ok, @default_remote_access_profile}

  def normalize_remote_access_profile(profile) when is_binary(profile) do
    normalized = String.trim(profile)

    if Regex.match?(@remote_access_profile_pattern, normalized) do
      {:ok, normalized}
    else
      {:error, :invalid_remote_access_profile}
    end
  end

  def normalize_remote_access_profile(_profile), do: {:error, :invalid_remote_access_profile}

  @doc """
  Opens a lease tied to the caller or the supplied owner PID. Passing a nil
  owner opens a direct lease that does not depend on a session process.
  Provisioning uses the delivery UUID to reuse its lease without renewal.
  """
  def open_remote_access_lease(%Device{} = device, opts \\ []) do
    ensure_remote_access_leases_manager!()
    owner = Keyword.get(opts, :owner, self())
    audit_owner = normalize_remote_access_audit_owner(Keyword.get(opts, :audit_owner))
    ttl_ms = Keyword.get(opts, :ttl_ms, @remote_access_lease_ttl_ms)
    profile = Keyword.get(opts, :profile)
    lease_ref = Ecto.UUID.generate()
    owner_kind = Keyword.get(opts, :owner_kind, if(is_nil(owner), do: "direct", else: "session"))
    owner_id = Keyword.get(opts, :owner_id, lease_ref)

    with true <- is_integer(ttl_ms) and ttl_ms > 0 and ttl_ms <= 4_294_967_295,
         true <- owner_kind in ["session", "direct", "provisioning"] and (is_pid(owner) or is_nil(owner)),
         true <- owner_kind != "session" or is_pid(owner),
         {:ok, owner_id} <- Ecto.UUID.cast(owner_id),
         {:ok, normalized_profile} <- normalize_remote_access_profile(profile || device.remote_access_default_profile) do
      attrs = %{
        id: lease_ref,
        owner_kind: owner_kind,
        owner_id: owner_id,
        audit_owner: audit_owner,
        profile: normalized_profile,
        expires_at: remote_access_expiry(ttl_ms)
      }

      GenServer.call(@remote_access_leases_name, {:open_remote_access_lease, device.id, owner, attrs})
    else
      false -> {:error, :invalid_remote_access_lease_options}
      :error -> {:error, :invalid_remote_access_owner}
      {:error, _reason} = error -> error
    end
  end

  @doc """
  Revokes one durable lease and atomically projects the newest remaining live
  lease's profile and expiry. Revocation cannot affect another owner's lease.
  """
  def close_remote_access_lease(nil), do: :ok

  def close_remote_access_lease(lease_ref) when is_binary(lease_ref) do
    ensure_remote_access_leases_manager!()

    case GenServer.call(@remote_access_leases_name, {:close_remote_access_lease, lease_ref}) do
      {:ok, device_id, _owner} -> broadcast_remote_access_change(device_id)
      :ok -> :ok
    end
  end

  def close_remote_access_lease(_lease_ref), do: :ok

  @doc """
  Closes all leases owned by a process.
  """
  def close_remote_access_leases_for(owner) when is_pid(owner) do
    ensure_remote_access_leases_manager!()

    @remote_access_leases_name
    |> GenServer.call({:close_remote_access_leases_for, owner})
    |> Enum.each(&broadcast_remote_access_change/1)

    :ok
  end

  def close_remote_access_leases_for(_owner), do: :ok

  @doc """
  Returns true when a lease ref is active.
  """
  def remote_access_lease_active?(lease_ref) when is_binary(lease_ref) do
    ensure_remote_access_leases_manager!()
    GenServer.call(@remote_access_leases_name, {:remote_access_lease_active?, lease_ref})
  end

  def remote_access_lease_active?(_lease_ref), do: false

  @doc false
  def sync_remote_access_leases do
    ensure_remote_access_leases_manager!()
    GenServer.call(@remote_access_leases_name, :sync_remote_access_leases)
  end

  @doc """
  Expires a remote-access lease. Intended for lease timeout messages.
  """
  def expire_remote_access_lease(lease_ref), do: close_remote_access_lease(lease_ref)

  @doc """
  Gets a single device.

  Raises `Ash.Error.Invalid` if the Device does not exist.
  """
  def get_device!(id), do: Domain.get_device!(id)

  def get_device(id), do: Domain.get_device(id)

  @doc """
  Creates a device.
  """
  def create_device(attrs \\ %{}) do
    case Domain.create_device(attrs) do
      {:ok, device} = result ->
        broadcast_device(:device_created, device)
        result

      result ->
        result
    end
  end

  @doc """
  Updates a device.
  """
  def update_device(%Device{} = device, attrs) do
    case Domain.update_device(device, attrs) do
      {:ok, device} = result ->
        broadcast_update_for_attrs(device, attrs)
        result

      {:error, _reason} = error ->
        error
    end
  end

  @doc """
  Deletes a device.
  """
  def delete_device(%Device{} = device) do
    case Domain.destroy_device(device) do
      :ok = result ->
        broadcast_device(:device_deleted, device)
        result

      result ->
        result
    end
  end

  @doc """
  Returns an AshPhoenix form for tracking device changes.
  """
  def change_device(device, attrs \\ %{})

  def change_device(%Device{id: nil} = _device, attrs) do
    Device
    |> AshPhoenix.Form.for_create(:create, domain: Domain, params: attrs)
  end

  def change_device(%Device{} = device, attrs) do
    device
    |> AshPhoenix.Form.for_update(:update, domain: Domain, params: attrs)
  end

  @command_policy_content_type "application/vnd.nixstasis.command-policy+json;version=1"
  @inline_command_policy_payload_limit 4096

  @doc "Stores a command for the next available heartbeat and returns the queued record or a write error."
  def queue_command(%Device{} = device, payload) do
    Domain.create_pending_command(%{
      device_id: device.id,
      command_payload: payload,
      status: :queued,
      queued_at: DateTime.utc_now()
    })
  end

  @doc "Replaces a queued policy inside the caller's transaction. Dispatch notifications after commit."
  def replace_command_policy(assignment) do
    payload = command_policy_command_payload(assignment)
    :ok = supersede_queued_command_policies(assignment.device_id)

    pending_command_attrs = %{
      device_id: assignment.device_id,
      command_payload: payload,
      status: :queued,
      queued_at: DateTime.utc_now()
    }

    PendingCommand
    |> Ash.Changeset.for_create(:create, pending_command_attrs)
    |> Ash.create(domain: Domain, return_notifications?: true)
    |> case do
      {:ok, command, notifications} -> {command, notifications}
      {:error, reason} -> Repo.rollback(reason)
    end
  end

  @doc "Serializes revision selection and command replacement, including a device's first assignment."
  def lock_policy_device(device_id) do
    Device
    |> Ash.Query.filter(id == ^device_id)
    |> Ash.Query.select([:id])
    |> Ash.Query.lock(:for_update)
    |> Ash.read_one!(domain: Domain)
    |> case do
      nil -> Repo.rollback(:device_not_found)
      device -> device
    end
  end

  def command_result_status(device_id, command_id) when is_binary(device_id) and is_binary(command_id) do
    case Ecto.UUID.cast(command_id) do
      {:ok, command_id} -> pending_command_result_status(device_id, command_id)
      :error -> :pending
    end
  end

  def command_result_status(_device_id, _command_id), do: :pending

  def command_succeeded?(device_id, command_id) when is_binary(device_id) and is_binary(command_id) do
    command_result_status(device_id, command_id) == :ok
  end

  def command_succeeded?(_device_id, _command_id), do: false

  @doc """
  Returns the acknowledgement state for a terminal `ssh_authorize` command.

  The command must belong to the device, use the dynamic SSH authorization type,
  and bind both payload names to the supplied terminal session ref.
  """
  def terminal_authorization_status(device_id, command_id, session_ref)
      when is_binary(device_id) and is_binary(command_id) and command_id != "" and is_binary(session_ref) do
    with {:ok, command_id} <- Ecto.UUID.cast(command_id),
         %PendingCommand{} = command <- read_pending_command(device_id, command_id),
         :ok <- validate_terminal_authorize_payload(command.command_payload, session_ref) do
      case command.status do
        :acked ->
          if command.command_payload["result_status"] == "ok", do: {:ok, :ok}, else: {:ok, :failed}

        _ ->
          {:ok, :pending}
      end
    else
      :error -> {:error, :invalid_command_id}
      nil -> {:error, :command_not_found}
      {:error, reason} -> {:error, reason}
    end
  end

  def terminal_authorization_status(_device_id, command_id, _session_ref)
      when is_nil(command_id) or command_id == "" do
    {:error, :missing_command_id}
  end

  def terminal_authorization_status(_device_id, _command_id, _session_ref),
    do: {:error, :invalid_command_id}

  @doc "Removes only unclaimed script commands for this run. Claimed commands are already in flight."
  def withdraw_script_commands(run_id, device_ids) do
    Repo.delete_all(
      from(command in PendingCommand,
        where: command.device_id in ^device_ids and command.status == :queued,
        where: fragment("?->>'type' IN ('run_script','install_script')", command.command_payload),
        where: fragment("?->>'workbench' = 'true'", command.command_payload),
        where: fragment("?->>'payload_ref' = ?", command.command_payload, ^run_id)
      )
    )
  end

  @doc """
  Queues a best-effort terminal revocation. Cleanup continues when a device
  is unreachable or the command cannot be queued.
  """
  def queue_terminal_revoke(%Device{} = device, session_ref)
      when is_binary(session_ref) and session_ref != "" do
    if terminal_revoke_queued?(device.id, session_ref) do
      :ok
    else
      payload_data =
        Jason.encode!(%{session_ref: session_ref})

      case queue_command(device, %{
             "type" => "ssh_revoke",
             "payload" => %{
               "content_type" => "application/vnd.nixstasis.ssh-revoke+json;version=1",
               "name" => session_ref,
               "data" => payload_data
             }
           }) do
        {:ok, _command} ->
          :ok

        {:error, reason} ->
          log_terminal_revoke_failure(device, reason)
      end
    end
  rescue
    exception ->
      log_terminal_revoke_failure(device, exception)
  catch
    kind, reason ->
      log_terminal_revoke_failure(device, {kind, reason})
  end

  def queue_terminal_revoke(_device, _session_ref), do: :ok

  defp terminal_revoke_queued?(device_id, session_ref) do
    case Repo.query(
           """
           SELECT 1
           FROM pending_commands
           WHERE device_id = $1
             AND command_payload->>'type' = 'ssh_revoke'
             AND command_payload->'payload'->>'name' = $2
           LIMIT 1
           """,
           [device_id, session_ref]
         ) do
      {:ok, %{rows: [_row | _rest]}} -> true
      _ -> false
    end
  rescue
    _ -> false
  end

  defp log_terminal_revoke_failure(device, reason) do
    Logger.warning("failed to queue terminal revoke for device #{device.id}: #{inspect(reason)}")
    :ok
  end

  @doc """
  Claims one bounded batch for delivery, skipping rows locked by another transaction.

  Returns the delivered commands or an empty list when none could be claimed.
  Cancellation can withdraw queued commands only until this claim commits.
  """
  def pop_pending_commands(%Device{} = device) do
    Repo.transaction(fn ->
      ids = claim_pending_command_ids(device.id)

      if ids == [] do
        []
      else
        PendingCommand
        |> Ash.Query.filter(id in ^ids)
        |> Ash.read!(domain: Domain)
      end
    end)
    |> case do
      {:ok, commands} -> commands
      _ -> []
    end
  end

  # The ids are selected once in a materialized CTE: PostgreSQL may re-run a
  # LIMIT subquery inside UPDATE ... WHERE id IN (...), claiming more than the limit.
  defp claim_pending_command_ids(device_id) do
    now = DateTime.utc_now()

    %{rows: rows} =
      Repo.query!(
        """
        WITH claimed AS MATERIALIZED (
          SELECT id
          FROM pending_commands
          WHERE device_id = $1::uuid AND status = 'queued'
          ORDER BY queued_at ASC, id ASC
          LIMIT $3
          FOR UPDATE SKIP LOCKED
        )
        UPDATE pending_commands
        SET status = 'delivered', delivered_at = $2, updated_at = $2
        FROM claimed
        WHERE pending_commands.id = claimed.id
        RETURNING pending_commands.id
        """,
        [Ecto.UUID.dump!(device_id), now, @default_pending_command_limit]
      )

    Enum.map(rows, fn [id] -> id end)
  end

  @doc """
  Acknowledges each known command with its domain changes in one transaction.

  Retries count as acknowledged without replaying side effects. Unknown and
  malformed IDs are ignored. A failed write marks the batch for retry while
  independent results still get their own transaction.
  """
  def acknowledge_command_results(%Device{} = device, results) when is_list(results) do
    Enum.reduce(results, {:ok, 0}, fn result, outcome ->
      with true <- is_map(result),
           {:ok, id} <- Ecto.UUID.cast(result["command_id"] || result[:command_id]) do
        case acknowledge_result(device, id, result) do
          {:ok, :unknown} ->
            outcome

          {:ok, notify} ->
            if notify, do: notify.()
            with {:ok, count} <- outcome, do: {:ok, count + 1}

          {:error, _} ->
            {:error, :acknowledgement_failed}
        end
      else
        _ -> outcome
      end
    end)
  end

  def acknowledge_command_results(_device, _results), do: {:error, "results must be a list"}

  defp acknowledge_result(device, id, result) do
    Ash.transact(PendingCommand, fn ->
      # Lock before inspecting status so concurrent submissions cannot both publish a result.
      lookup =
        PendingCommand
        |> Ash.Query.filter(device_id == ^device.id and id == ^id)
        |> Ash.Query.lock(:for_update)
        |> Ash.read_one(domain: Domain)

      case lookup do
        {:error, _} = error ->
          error

        {:ok, nil} ->
          :unknown

        {:ok, %{status: :acked}} ->
          nil

        {:ok, command} ->
          result = replace_nuls(result)

          payload = merge_command_result(command.command_payload, result)

          with {:ok, notify} <- route_result(device, command.command_payload, result),
               {:ok, _} <- Domain.update_pending_command(command, %{status: :acked, command_payload: payload}) do
            notify
          end
      end
    end)
  end

  defp merge_command_result(payload, result) do
    status = result["status"] || result[:status]

    payload
    |> Map.put("result", result)
    |> Map.put("result_status", if(status in ["OK", :OK], do: "ok", else: "failed"))
    |> Map.put("result_received_at", DateTime.utc_now())
  end

  # PostgreSQL rejects NUL in both text and JSONB. Normalize once for the
  # command record and its policy or workbench write in the same transaction.
  defp replace_nuls(value) when is_binary(value), do: String.replace(value, "\0", "�")
  defp replace_nuls(values) when is_list(values), do: Enum.map(values, &replace_nuls/1)

  defp replace_nuls(values) when is_map(values) do
    # Replacing NUL with U+FFFD in keys could silently combine distinct fields.
    escape_keys? = Enum.any?(values, fn {key, _} -> is_binary(key) and String.contains?(key, "\0") end)

    Map.new(values, fn {key, value} ->
      key = if escape_keys? and is_binary(key), do: escape_result_key(key), else: key
      {key, replace_nuls(value)}
    end)
  end

  defp replace_nuls(value), do: value

  defp escape_result_key(key) do
    key |> String.replace("\\", "\\\\") |> String.replace("\0", "\\u0000")
  end

  # A standalone payload reference may also be a UUID. Only workbench commands own a run.
  defp route_result(device, %{"workbench" => true, "type" => type} = payload, result)
       when type in ["run_script", "install_script"] do
    Nixstasis.Scripts.ingest_command_result(device, payload, result)
  end

  defp route_result(_device, %{"type" => "apply_command_policy", "payload_ref" => id}, result) do
    Nixstasis.CommandAllowlists.ingest_command_result(id, result)
  end

  defp route_result(_device, _payload, _result), do: {:ok, nil}

  def get_command_payload(%Device{} = device, ref) when is_binary(ref) do
    with {:ok, command_payload} <- find_payload_by_ref(device.id, ref),
         {:ok, payload} <- extract_command_payload(command_payload) do
      {:ok, payload}
    else
      _ -> {:error, :not_found}
    end
  end

  def get_command_payload(_device, _ref), do: {:error, :not_found}

  @doc """
  Checks if a device is online.
  Online is defined as seen within the last 5 minutes.
  """
  def online?(%Device{} = device) do
    case device.last_seen_at do
      nil -> false
      time -> DateTime.diff(DateTime.utc_now(), time, :minute) < 5
    end
  end

  defp ensure_remote_access_leases_manager! do
    unless Process.whereis(@remote_access_leases_name) do
      raise RuntimeError,
        message: "#{inspect(@remote_access_leases_name)} is not running; check supervision tree ordering"
    end
  end

  defp remote_access_expiry(ttl_ms) do
    DateTime.add(DateTime.utc_now(), ttl_ms, :millisecond)
  end

  defp normalize_remote_access_audit_owner(owner) when is_binary(owner) do
    case String.trim(owner) do
      "" -> nil
      owner -> String.slice(owner, 0, 255)
    end
  end

  defp normalize_remote_access_audit_owner(_owner), do: nil

  @doc false
  def broadcast_remote_access_change(%Device{} = device), do: broadcast_device(:device_remote_access_changed, device)

  def broadcast_remote_access_change(device_id) do
    if device = Repo.get(Device, device_id), do: broadcast_remote_access_change(device)
    :ok
  end

  defp global_group_visibility?(%GroupAuthorization{} = authorization) do
    authorization.can_manage_all_devices? and is_nil(authorization.authorized_device_ids)
  end

  defp list_global_group_rows(include_archived?) do
    from(group in "device_groups",
      left_join: membership in "device_group_memberships",
      on: membership.group_id == group.id,
      where: ^include_archived? or is_nil(group.archived_at),
      group_by: [group.id, group.name, group.name_key, group.description, group.archived_at],
      order_by: [asc: group.name, asc: group.id],
      select: %{
        group: %{
          id: type(group.id, Ecto.UUID),
          name: group.name,
          name_key: group.name_key,
          description: group.description,
          archived_at: group.archived_at
        },
        visible_device_count: count(membership.device_id, :distinct)
      }
    )
    |> Repo.all()
  end

  defp list_scoped_group_rows(%MapSet{} = ids, include_archived?) do
    list_scoped_group_rows(MapSet.to_list(ids), include_archived?)
  end

  defp list_scoped_group_rows([], _include_archived?), do: []

  defp list_scoped_group_rows(authorized_device_ids, include_archived?) do
    query =
      from(group in "device_groups",
        join: membership in "device_group_memberships",
        on: membership.group_id == group.id,
        where: ^include_archived? or is_nil(group.archived_at),
        group_by: [group.id, group.name, group.name_key, group.description, group.archived_at],
        order_by: [asc: group.name, asc: group.id],
        select: %{
          group: %{
            id: type(group.id, Ecto.UUID),
            name: group.name,
            name_key: group.name_key,
            description: group.description,
            archived_at: group.archived_at
          },
          visible_device_count: count(membership.device_id, :distinct)
        }
      )

    query =
      case authorized_device_ids do
        nil -> query
        ids -> from([group, membership] in query, where: type(membership.device_id, Ecto.UUID) in ^ids)
      end

    Repo.all(query)
  end

  defp membership_device_ids(group_id, authorized_device_ids) do
    query =
      from(membership in "device_group_memberships",
        join: group in "device_groups",
        on: group.id == membership.group_id,
        where: type(group.id, Ecto.UUID) == ^group_id,
        where: is_nil(group.archived_at),
        select: type(membership.device_id, Ecto.UUID)
      )

    query =
      case authorized_device_ids do
        nil -> query
        %MapSet{} = ids -> restrict_membership_query(query, MapSet.to_list(ids))
        ids when is_list(ids) -> restrict_membership_query(query, ids)
        _ids -> restrict_membership_query(query, [])
      end

    Repo.all(query)
  end

  defp restrict_membership_query(query, ids) do
    from([membership, group] in query, where: type(membership.device_id, Ecto.UUID) in ^ids)
  end

  defp publish_metadata_result({:ok, %{id: group_id}} = result, action, authorization) do
    publish_group_operation(action, group_id, [], authorization, true)
    result
  end

  defp publish_metadata_result(result, _action, _authorization), do: result

  defp publish_delete_result(:ok, group_id, authorization) do
    {:ok, group_id} = Ecto.UUID.cast(group_id)
    publish_group_operation(:permanent_delete, group_id, [], authorization, true)
    :ok
  end

  defp publish_delete_result(result, _group_id, _authorization), do: result

  defp publish_membership_result(
         {:ok, %{group_id: group_id, changed_device_ids: changed_ids}} = result,
         action,
         authorization
       ) do
    publish_group_operation(action, group_id, changed_ids, authorization, changed_ids != [])
    result
  end

  defp publish_membership_result(result, _action, _authorization), do: result

  defp publish_group_operation(action, group_id, device_ids, authorization, refresh?) do
    GroupAudit.emit(action, authorization.actor_id, group_id, device_ids)

    if refresh? do
      Phoenix.PubSub.broadcast(Nixstasis.PubSub, "devices", :device_groups_changed)
    end

    :ok
  end

  defp mutate_group_memberships(action, group_id, device_ids, authorization)
       when action in [:add, :remove] do
    with {:ok, group_id} <- cast_group_id(group_id),
         {:ok, device_ids} <- cast_device_ids(device_ids),
         :ok <- authorize_group_memberships(authorization, device_ids) do
      run_group_transaction(fn ->
        run_membership_transaction(action, group_id, device_ids, authorization)
      end)
    end
  end

  defp run_membership_transaction(action, group_id, device_ids, authorization) do
    with {:ok, group} <- lock_device_group(group_id),
         :ok <- ensure_active_group(group),
         :ok <- authorize_group_visibility(group_id, authorization),
         :ok <- authorize_group_memberships(authorization, device_ids),
         :ok <- lock_existing_devices(device_ids) do
      memberships = current_group_memberships(group_id, device_ids)
      apply_membership_change(action, group_id, device_ids, memberships)
    end
  end

  defp ensure_active_group(%DeviceGroup{archived_at: nil}), do: :ok
  defp ensure_active_group(%DeviceGroup{}), do: {:error, :group_archived}

  defp authorize_group_visibility(_group_id, %GroupAuthorization{authorized_device_ids: nil}), do: :ok

  defp authorize_group_visibility(group_id, %GroupAuthorization{} = authorization) do
    if membership_device_ids(group_id, authorization.authorized_device_ids) == [] do
      {:error, :group_not_visible}
    else
      :ok
    end
  end

  defp cast_device_ids(device_ids) when is_list(device_ids) do
    Enum.reduce_while(device_ids, {:ok, []}, fn device_id, {:ok, valid_ids} ->
      case Ecto.UUID.cast(device_id) do
        {:ok, valid_id} -> {:cont, {:ok, append_unique(valid_ids, valid_id)}}
        :error -> {:halt, {:error, :devices_not_found}}
      end
    end)
  end

  defp cast_device_ids(_device_ids), do: {:error, :devices_not_found}

  defp append_unique(ids, id), do: if(id in ids, do: ids, else: ids ++ [id])

  defp authorize_group_memberships(%GroupAuthorization{} = authorization, device_ids) do
    cond do
      not valid_actor_id?(authorization.actor_id) -> {:error, :missing_actor}
      not authorization.can_manage_devices? -> {:error, :unauthorized}
      is_nil(authorization.authorized_device_ids) -> :ok
      MapSet.subset?(MapSet.new(device_ids), authorization.authorized_device_ids) -> :ok
      true -> {:error, :unauthorized_devices}
    end
  end

  defp lock_existing_devices([]), do: :ok

  defp lock_existing_devices(device_ids) do
    dumped_ids = Enum.map(device_ids, &Ecto.UUID.dump!/1)

    %{num_rows: count} =
      Repo.query!("SELECT id FROM devices WHERE id = ANY($1::uuid[]) FOR UPDATE", [dumped_ids])

    if count == length(device_ids), do: :ok, else: {:error, :devices_not_found}
  end

  defp current_group_memberships(_group_id, []), do: []

  defp current_group_memberships(group_id, device_ids) do
    DeviceGroupMembership
    |> Ash.Query.filter(group_id == ^group_id and device_id in ^device_ids)
    |> Ash.read!(domain: Domain)
  end

  defp apply_membership_change(:add, group_id, device_ids, memberships) do
    existing_ids = MapSet.new(memberships, & &1.device_id)
    changed_ids = Enum.reject(device_ids, &MapSet.member?(existing_ids, &1))

    persist_added_memberships(group_id, device_ids, changed_ids)
  end

  defp apply_membership_change(:remove, group_id, device_ids, memberships) do
    by_device_id = Map.new(memberships, &{&1.device_id, &1})
    changed_ids = Enum.filter(device_ids, &Map.has_key?(by_device_id, &1))

    persist_removed_memberships(group_id, device_ids, changed_ids, by_device_id)
  end

  defp persist_added_memberships(group_id, device_ids, changed_ids) do
    changed_ids
    |> Enum.reduce_while({:ok, []}, fn device_id, {:ok, notifications} ->
      case Domain.create_device_group_membership(
             %{group_id: group_id, device_id: device_id},
             return_notifications?: true
           ) do
        {:ok, _membership, new_notifications} ->
          {:cont, {:ok, notifications ++ new_notifications}}

        {:error, reason} ->
          {:halt, {:error, reason}}
      end
    end)
    |> membership_result(group_id, device_ids, changed_ids)
  end

  defp persist_removed_memberships(group_id, device_ids, changed_ids, by_device_id) do
    changed_ids
    |> Enum.reduce_while({:ok, []}, fn device_id, {:ok, notifications} ->
      case Domain.destroy_device_group_membership(by_device_id[device_id], return_notifications?: true) do
        {:ok, new_notifications} -> {:cont, {:ok, notifications ++ new_notifications}}
        {:error, reason} -> {:halt, {:error, reason}}
      end
    end)
    |> membership_result(group_id, device_ids, changed_ids)
  end

  defp membership_result({:ok, notifications}, group_id, device_ids, changed_ids) do
    {:ok, %{group_id: group_id, device_ids: device_ids, changed_device_ids: changed_ids}, notifications}
  end

  defp membership_result({:error, reason}, _group_id, _device_ids, _changed_ids),
    do: {:error, reason}

  defp authorize_group_metadata(%GroupAuthorization{} = authorization) do
    cond do
      not valid_actor_id?(authorization.actor_id) -> {:error, :missing_actor}
      not authorization.can_manage_devices? -> {:error, :unauthorized}
      not authorization.can_manage_all_devices? -> {:error, :unauthorized}
      not is_nil(authorization.authorized_device_ids) -> {:error, :unauthorized}
      true -> :ok
    end
  end

  defp valid_actor_id?(actor_id) when is_binary(actor_id), do: String.trim(actor_id) != ""
  defp valid_actor_id?(_actor_id), do: false

  defp metadata_attrs(attrs) do
    Map.take(attrs, [:name, :description, "name", "description"])
  end

  defp mutate_group(group_id, authorization, operation) do
    with :ok <- authorize_group_metadata(authorization),
         {:ok, group_id} <- cast_group_id(group_id) do
      run_locked_group_transaction(group_id, operation)
    end
  end

  defp run_locked_group_transaction(group_id, operation) do
    run_group_transaction(fn -> apply_to_locked_group(group_id, operation) end)
  end

  defp apply_to_locked_group(group_id, operation) do
    case lock_device_group(group_id) do
      {:ok, group} -> operation.(group)
      {:error, reason} -> {:error, reason}
    end
  end

  defp delete_archived_group(%DeviceGroup{archived_at: nil}), do: {:error, :group_not_archived}

  defp delete_archived_group(%DeviceGroup{} = group) do
    case Domain.destroy_device_group(group, return_notifications?: true) do
      {:ok, notifications} -> {:ok, :deleted, notifications}
      {:error, reason} -> {:error, reason}
    end
  end

  defp cast_group_id(group_id) do
    case Ecto.UUID.cast(group_id) do
      {:ok, group_id} -> {:ok, group_id}
      :error -> {:error, :group_not_found}
    end
  end

  defp lock_device_group(group_id) do
    case Repo.query!("SELECT id FROM device_groups WHERE id = $1::uuid FOR UPDATE", [Ecto.UUID.dump!(group_id)]).rows do
      [[_id]] -> Domain.get_device_group(group_id)
      [] -> {:error, :group_not_found}
    end
  end

  defp run_group_transaction(operation) do
    Repo.transaction(fn ->
      case operation.() do
        {:ok, value, notifications} -> {value, notifications}
        {:ok, value} -> {value, []}
        :ok -> {:ok, []}
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
    |> case do
      {:ok, {:ok, notifications}} ->
        Ash.Notifier.notify(notifications)
        :ok

      {:ok, {:deleted, notifications}} ->
        Ash.Notifier.notify(notifications)
        :ok

      {:ok, {value, notifications}} ->
        Ash.Notifier.notify(notifications)
        {:ok, value}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp filter_value(filter, key) when is_map(filter) do
    Map.get(filter, key) || Map.get(filter, to_string(key))
  end

  defp filter_value(_filter, _key), do: nil

  defp list_devices_by_ids([]), do: []

  defp list_devices_by_ids(ids) do
    Device
    |> Ash.Query.filter(id in ^ids)
    |> Ash.read!(domain: Domain)
  end

  defp broadcast_update_for_attrs(%Device{} = device, attrs) when is_map(attrs) and map_size(attrs) > 0 do
    events =
      []
      |> maybe_add_update_event(attrs, :approval_status, :device_approval_status_changed)
      |> maybe_add_update_event(attrs, :last_seen_at, :device_last_seen_updated)
      |> maybe_add_update_event(attrs, :remote_access_requested, :device_remote_access_changed)
      |> maybe_add_update_event(attrs, :remote_access_profile, :device_remote_access_changed)

    case events do
      [] -> broadcast_device(:device_updated, device)
      events -> Enum.each(events, &broadcast_device(&1, device))
    end
  end

  defp broadcast_update_for_attrs(_device, _attrs), do: :ok

  defp maybe_add_update_event(events, attrs, key, event) do
    if Map.has_key?(attrs, key) or Map.has_key?(attrs, to_string(key)) do
      [event | events]
    else
      events
    end
  end

  defp broadcast_device(event, %Device{} = device) do
    Phoenix.PubSub.broadcast(Nixstasis.PubSub, "devices", {event, device_broadcast_payload(device)})
  end

  defp device_broadcast_payload(%Device{} = device) do
    %{
      id: device.id,
      mac_address: device.mac_address,
      approval_status: device.approval_status,
      last_seen_at: device.last_seen_at,
      remote_access_requested: device.remote_access_requested
    }
  end

  defp read_pending_command(device_id, command_id) do
    PendingCommand
    |> Ash.Query.filter(device_id == ^device_id and id == ^command_id)
    |> Ash.read_one!(domain: Domain)
  rescue
    error ->
      Logger.warning(
        "Failed to fetch pending command #{inspect(command_id)} for device #{device_id}: #{Exception.message(error)}"
      )

      nil
  end

  defp validate_terminal_authorize_payload(payload, session_ref) when is_map(payload) do
    nested_payload = Map.get(payload, "payload", %{})

    cond do
      payload["type"] != "ssh_authorize" ->
        {:error, :invalid_command_type}

      not is_map(nested_payload) ->
        {:error, :invalid_command_payload}

      nested_payload["content_type"] != "application/vnd.nixstasis.ssh-authorize+json;version=1" ->
        {:error, :invalid_command_payload}

      nested_payload["name"] != session_ref ->
        {:error, :session_mismatch}

      true ->
        validate_terminal_authorize_data(nested_payload["data"], session_ref)
    end
  end

  defp validate_terminal_authorize_payload(_payload, _session_ref), do: {:error, :invalid_command_payload}

  defp validate_terminal_authorize_data(data, session_ref) when is_binary(data) do
    case Jason.decode(data) do
      {:ok, %{"session_ref" => ^session_ref}} -> :ok
      {:ok, _payload} -> {:error, :session_mismatch}
      {:error, _reason} -> {:error, :invalid_command_payload}
    end
  end

  defp validate_terminal_authorize_data(_data, _session_ref), do: {:error, :invalid_command_payload}

  defp pending_command_result_status(device_id, command_id) do
    case read_pending_command(device_id, command_id) do
      %{status: :acked, command_payload: %{} = payload} ->
        case payload["result_status"] || payload[:result_status] do
          "ok" -> :ok
          _ -> :failed
        end

      _ ->
        :pending
    end
  end

  defp command_policy_command_payload(assignment) do
    payload_data =
      Jason.encode!(%{
        assignment_id: assignment.id,
        version: assignment.version,
        revision: assignment.revision,
        commands: Map.get(assignment.resolved_policy, "commands", %{})
      })

    deferred? = byte_size(payload_data) > @inline_command_policy_payload_limit

    %{
      "type" => "apply_command_policy",
      "payload_ref" => assignment.id,
      "defer_payload" => deferred?,
      "payload" => %{
        "content_type" => @command_policy_content_type,
        "name" => assignment.version,
        "data" => payload_data
      }
    }
  end

  defp supersede_queued_command_policies(device_id) do
    Repo.delete_all(
      from(command in PendingCommand,
        where: command.device_id == ^device_id,
        where: command.status == :queued,
        where: fragment("?->>? = ?", command.command_payload, "type", "apply_command_policy")
      )
    )

    :ok
  end

  defp find_payload_by_ref(device_id, ref) do
    payload_map =
      Repo.one(
        from command in PendingCommand,
          where: command.device_id == ^device_id,
          where: fragment("?->>? = ?", command.command_payload, "payload_ref", ^ref),
          order_by: [desc: command.inserted_at],
          limit: 1,
          select: command.command_payload
      )

    case payload_map do
      nil -> {:error, :not_found}
      payload when is_map(payload) -> {:ok, payload}
      _ -> {:error, :not_found}
    end
  end

  defp generate_device_token do
    32
    |> :crypto.strong_rand_bytes()
    |> Base.url_encode64(padding: false)
  end

  defp claim_registration_token_hash(device_id, token_hash) do
    {count, _} =
      Repo.update_all(
        from(device in Device,
          where: device.id == ^device_id and device.approval_status == :pending and is_nil(device.api_token_hash)
        ),
        set: [api_token_hash: token_hash]
      )

    if count == 1 do
      get_device(device_id)
    else
      {:error, :forbidden}
    end
  end

  defp update_device_token_hash(device_id, token_hash) do
    {count, _} =
      Repo.update_all(
        from(device in Device, where: device.id == ^device_id),
        set: [api_token_hash: token_hash]
      )

    if count == 1 do
      get_device(device_id)
    else
      {:error, :not_found}
    end
  end

  defp hash_registration_token(token), do: "registration:" <> hash_device_token(token)

  defp hash_device_token(token) do
    :crypto.hash(:sha256, token)
    |> Base.encode16(case: :lower)
  end

  defp extract_command_payload(payload) do
    command_payload =
      payload["payload"] || payload[:payload] ||
        %{
          "content_type" => payload["content_type"] || payload[:content_type],
          "name" => payload["name"] || payload[:name],
          "data" => payload["data"] || payload[:data]
        }

    case command_payload do
      %{} = map -> {:ok, map}
      _ -> {:error, :not_found}
    end
  end
end
