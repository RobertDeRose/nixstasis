defmodule Nixstasis.Devices.Device do
  @moduledoc """
  The Device resource.

  This resource represents a device in the Nixstasis system, capturing essential
  attributes such as MAC address, product name, approval status, and metadata.
  """

  use Ash.Resource,
    data_layer: AshPostgres.DataLayer,
    domain: Nixstasis.Domain,
    authorizers: [Ash.Policy.Authorizer],
    extensions: [AshJsonApi.Resource]

  alias Nixstasis.Devices
  alias Nixstasis.Monitoring

  @runtime_device_fields [
    id: [type: :uuid, allow_nil?: false],
    mac_address: [type: :string, allow_nil?: false],
    product_name: [type: :string],
    account_number: [type: :string],
    approval_status: [type: Nixstasis.Types.ApprovalStatus, allow_nil?: false],
    last_seen_at: [type: :utc_datetime],
    schema: [type: :map, allow_nil?: false],
    metadata: [type: :map, allow_nil?: false],
    remote_access_requested: [type: :boolean, allow_nil?: false],
    remote_access_profile: [type: :string, allow_nil?: false],
    api_token: [type: :string],
    registration_token: [type: :string]
  ]

  @runtime_list_device_fields [
    id: [type: :uuid, allow_nil?: false],
    mac_address: [type: :string, allow_nil?: false],
    product_name: [type: :string],
    account_number: [type: :string],
    approval_status: [type: Nixstasis.Types.ApprovalStatus, allow_nil?: false],
    last_seen_at: [type: :utc_datetime],
    schema: [type: :map, allow_nil?: false],
    metadata: [type: :map, allow_nil?: false]
  ]

  @runtime_response_fields [
    data: [type: :map, allow_nil?: false, constraints: [fields: @runtime_device_fields]]
  ]

  @runtime_list_response_fields [
    data: [type: {:array, :map}, allow_nil?: false, constraints: [items: [fields: @runtime_list_device_fields]]],
    meta: [type: :map, allow_nil?: false]
  ]

  @heartbeat_command_fields [
    command_id: [type: :string, allow_nil?: false],
    type: [type: :string, allow_nil?: false],
    args: [type: {:array, :string}, allow_nil?: false],
    payload: [type: :map],
    public_key: [type: :string],
    payload_ref: [type: :string],
    queued_at: [type: :utc_datetime, allow_nil?: false]
  ]

  @heartbeat_probe_fields [
    catalog_version: [type: :string, allow_nil?: false],
    package_names: [type: {:array, :string}, allow_nil?: false],
    command_probes: [
      type: {:array, :map},
      allow_nil?: false,
      constraints: [
        items: [
          fields: [
            name: [type: :string, allow_nil?: false],
            os_family: [type: :string],
            package_name: [type: :string],
            command_path: [type: :string, allow_nil?: false]
          ]
        ]
      ]
    ]
  ]

  @heartbeat_profile_fields [
    name: [type: :string, allow_nil?: false],
    version: [type: :integer, allow_nil?: false]
  ]

  @heartbeat_data_fields [
    commands: [
      type: {:array, :map},
      allow_nil?: false,
      constraints: [items: [fields: @heartbeat_command_fields]]
    ],
    remote_access_token: [type: :string],
    remote_access_expires_at_ms: [type: :integer],
    remote_access_lease_id: [type: :uuid],
    remote_access_profile: [type: :map, constraints: [fields: @heartbeat_profile_fields]],
    command_inventory_probe: [type: :map, constraints: [fields: @heartbeat_probe_fields]]
  ]

  @heartbeat_response_fields [
    data: [type: :map, allow_nil?: false, constraints: [fields: @heartbeat_data_fields]]
  ]

  @command_result_fields [
    command_id: [type: :string, allow_nil?: false],
    status: [type: :string, allow_nil?: false],
    output: [type: :map],
    error: [type: :string]
  ]

  @acknowledge_response_fields [
    data: [
      type: :map,
      allow_nil?: false,
      constraints: [fields: [acknowledged_count: [type: :integer, allow_nil?: false]]]
    ]
  ]

  @command_payload_fields [
    content_type: [type: :string],
    name: [type: :string],
    data: [type: :string]
  ]

  postgres do
    table "devices"
    repo Nixstasis.Repo

    custom_indexes do
      index [:account_number]
      index [:ipv4_address]
      index [:product_name]
      index [:approval_status]
      index [:schema], using: "gin"
      index [:metadata], using: "gin"
    end
  end

  json_api do
    type "device"
  end

  actions do
    defaults [:read, :destroy]

    create :create do
      accept [
        :mac_address,
        :product_name,
        :account_number,
        :ipv4_address,
        :approval_status,
        :last_seen_at,
        :schema,
        :metadata,
        :remote_access_requested
      ]

      change {Nixstasis.Devices.Changes.FormatMacAddress, []}
      validate {Nixstasis.Devices.Validations.SchemaDefinition, []}
      change Nixstasis.Devices.Changes.RemoteAccessProjection
    end

    create :register do
      accept [
        :mac_address,
        :product_name,
        :account_number,
        :ipv4_address,
        :last_seen_at,
        :schema,
        :metadata,
        :remote_access_requested
      ]

      change {Nixstasis.Devices.Changes.FormatMacAddress, []}
      validate {Nixstasis.Devices.Validations.SchemaDefinition, []}

      change Nixstasis.Devices.Changes.RemoteAccessProjection

      upsert? true
      upsert_identity :unique_mac_address

      upsert_fields {:replace_all_except,
                     [
                       :id,
                       :approval_status,
                       :api_token_hash,
                       :remote_access_requested,
                       :remote_access_default_profile,
                       :remote_access_profile,
                       :remote_access_expires_at,
                       :remote_access_owner,
                       :ssh_host_key,
                       :ssh_host_key_pending,
                       :ssh_host_key_trusted_at,
                       :ssh_host_key_trusted_by,
                       :ssh_host_key_previous_fingerprint
                     ]}
    end

    update :update do
      require_atomic? false

      accept [
        :mac_address,
        :product_name,
        :account_number,
        :ipv4_address,
        :approval_status,
        :last_seen_at,
        :schema,
        :metadata,
        :remote_access_requested,
        :remote_access_profile
      ]

      change {Nixstasis.Devices.Changes.FormatMacAddress, []}
      validate {Nixstasis.Devices.Validations.SchemaDefinition, []}
      validate {Nixstasis.Devices.Validations.ApprovalTransition, []}
      change Nixstasis.Devices.Changes.RemoteAccessProjection
    end

    update :update_ssh_host_key_state do
      require_atomic? false

      accept [
        :ssh_host_key,
        :ssh_host_key_pending,
        :ssh_host_key_trusted_at,
        :ssh_host_key_trusted_by,
        :ssh_host_key_previous_fingerprint
      ]
    end

    action :list_runtime_devices, :map do
      constraints fields: @runtime_list_response_fields

      argument :product, :string
      argument :account_number, :string
      argument :approval_status, :string
      argument :connectivity_status, :string
      argument :ipv4_address, :string

      run fn input, context ->
        case Map.get(context, :actor) do
          nil -> {:ok, Devices.runtime_list(input.arguments, authorized_device_ids: MapSet.new())}
          actor -> {:ok, Devices.runtime_list(input.arguments, actor: actor)}
        end
      end
    end

    action :register_runtime_device, :map do
      constraints fields: @runtime_response_fields

      argument :mac_address, :string, allow_nil?: false
      argument :product_name, :string
      argument :account_number, :string
      argument :ipv4_address, :string
      argument :schema_definition, :map
      argument :metadata, :map
      argument :remote_access_requested, :boolean
      argument :registration_token, :string, sensitive?: true
      argument :replacement_token, :string, sensitive?: true

      run fn input, _context ->
        case Devices.register_runtime_device(input.arguments) do
          {:error, :forbidden} ->
            {:error, Ash.Error.Forbidden.Policy.exception(custom_message: "invalid registration proof")}

          result ->
            result
        end
      end
    end

    action :heartbeat, :map do
      constraints fields: @heartbeat_response_fields

      argument :device_id, :uuid, allow_nil?: false
      argument :telemetry, :map, default: %{}
      argument :connection_status, :map, default: %{}
      argument :pause_commands, :boolean, default: false
      argument :command_inventory, :map
      argument :ssh_host_key, :string

      run fn input, _context ->
        case Devices.get_device(input.arguments.device_id) do
          {:ok, device} when is_map(device) ->
            case Monitoring.heartbeat(device, heartbeat_payload(input.arguments)) do
              {:ok, updated_device, commands} ->
                {:ok, %{data: Monitoring.heartbeat_response_data(updated_device, commands)}}

              {:error, {:telemetry_limits, message}} ->
                {:error, Ash.Error.Action.InvalidArgument.exception(field: :telemetry, message: message)}

              {:error, _reason} ->
                {:error, "heartbeat processing failed"}
            end

          {:ok, nil} ->
            {:error, "device not found"}

          {:error, _reason} ->
            {:error, "device not found"}
        end
      end
    end

    action :acknowledge_command_results, :map do
      constraints fields: @acknowledge_response_fields

      argument :device_id, :uuid, allow_nil?: false

      argument :results, {:array, :map},
        allow_nil?: false,
        constraints: [items: [fields: @command_result_fields]]

      run fn input, _context ->
        case Devices.get_device(input.arguments.device_id) do
          {:ok, device} when is_map(device) ->
            results = input.arguments.results

            case Devices.acknowledge_command_results(device, results) do
              {:ok, count} -> {:ok, %{data: %{acknowledged_count: count}}}
              {:error, :acknowledgement_failed} -> {:error, "could not record command results"}
            end

          {:ok, nil} ->
            {:error, Ash.Error.Query.NotFound.exception()}

          {:error, _reason} ->
            {:error, Ash.Error.Query.NotFound.exception()}
        end
      end
    end

    action :fetch_command_payload, :map do
      constraints fields: @command_payload_fields

      argument :device_id, :uuid, allow_nil?: false
      argument :ref, :string, allow_nil?: false

      run fn input, _context ->
        case Devices.get_device(input.arguments.device_id) do
          {:ok, device} when is_map(device) ->
            case Devices.get_command_payload(device, input.arguments.ref) do
              {:ok, payload} -> {:ok, payload}
              {:error, :not_found} -> {:error, Ash.Error.Query.NotFound.exception()}
            end

          {:ok, nil} ->
            {:error, Ash.Error.Query.NotFound.exception()}

          {:error, _reason} ->
            {:error, Ash.Error.Query.NotFound.exception()}
        end
      end
    end
  end

  policies do
    bypass actor_absent() do
      authorize_if always()
    end

    policy action_type(:read) do
      authorize_if expr(
                     ^actor(:can_view_device_data) == true and
                       (^actor(:unscoped_device_access) == true or id in ^actor(:authorized_device_ids))
                   )
    end

    policy action(:list_runtime_devices) do
      authorize_if actor_attribute_equals(:can_view_device_data, true)
    end

    policy action_type([:create, :update, :destroy]) do
      # Operator mutations are admitted and scoped by JsonApiPermissions.
      authorize_if actor_present()
    end

    policy action([:heartbeat, :acknowledge_command_results, :fetch_command_payload]) do
      # JsonApiPermissions authenticates the device before installing its actor.
      authorize_if expr(^actor(:id) == ^arg(:device_id))
    end
  end

  defp heartbeat_payload(arguments) do
    Map.take(arguments, [:telemetry, :connection_status, :pause_commands, :command_inventory, :ssh_host_key])
  end

  attributes do
    uuid_primary_key :id

    attribute :mac_address, :string do
      allow_nil? false
      constraints match: ~r/^([0-9A-F]{2}[:-]?){5}[0-9A-F]{2}$/i
      public? true
    end

    attribute :product_name, :string do
      public? true
    end

    attribute :account_number, :string do
      constraints min_length: 5, match: ~r/^\d+$/
      public? true
    end

    attribute :ipv4_address, :string do
      constraints match: ~r/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
      public? true
    end

    attribute :approval_status, Nixstasis.Types.ApprovalStatus do
      allow_nil? false
      default :pending
      public? true
    end

    attribute :api_token_hash, :string

    attribute :last_seen_at, :utc_datetime do
      public? true
    end

    attribute :schema, :map do
      allow_nil? false
      default %{}
      public? true
    end

    attribute :metadata, :map do
      allow_nil? false
      default %{}
      public? true
    end

    attribute :remote_access_requested, :boolean do
      allow_nil? false
      default false
      public? true
    end

    attribute :remote_access_expires_at, :utc_datetime_usec

    attribute :remote_access_owner, :string

    attribute :remote_access_default_profile, :string do
      allow_nil? false
      default "default"
      constraints match: ~r/^[a-z][a-z0-9._-]{0,63}$/
    end

    attribute :ssh_host_key, :string

    attribute :ssh_host_key_pending, :string

    attribute :ssh_host_key_trusted_at, :utc_datetime_usec

    attribute :ssh_host_key_trusted_by, :string

    attribute :ssh_host_key_previous_fingerprint, :string

    attribute :remote_access_profile, :string do
      allow_nil? false
      default "default"
      constraints match: ~r/^[a-z][a-z0-9._-]{0,63}$/
      public? true
    end

    timestamps()
  end

  relationships do
    has_many :pending_commands, Nixstasis.Devices.PendingCommand do
      public? true
    end

    has_many :telemetry_events, Nixstasis.Monitoring.Telemetry do
      public? true
    end

    has_many :alerts, Nixstasis.Monitoring.Alert do
      public? true
    end

    has_many :command_policy_assignments, Nixstasis.CommandAllowlists.DevicePolicyAssignment do
      public? true
    end

    has_many :device_group_memberships, Nixstasis.Devices.DeviceGroupMembership do
      destination_attribute :device_id
    end

    many_to_many :device_groups, Nixstasis.Devices.DeviceGroup do
      through Nixstasis.Devices.DeviceGroupMembership
      source_attribute_on_join_resource :device_id
      destination_attribute_on_join_resource :group_id
    end
  end

  identities do
    identity :unique_mac_address, [:mac_address]
  end

  @doc """
  Normalizes a filter input value.
  Returns trimmed binary values and `nil` for empty/non-binary inputs.
  """
  def normalize_filter_value(value) when is_binary(value) do
    value
    |> String.trim()
    |> case do
      "" -> nil
      trimmed -> trimmed
    end
  end

  def normalize_filter_value(_), do: nil
end
