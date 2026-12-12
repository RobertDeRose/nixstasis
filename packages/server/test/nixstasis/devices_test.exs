defmodule Nixstasis.DevicesTest do
  use Nixstasis.DataCase

  import ExUnit.CaptureLog

  alias Nixstasis.Devices
  alias Nixstasis.Devices.FrpsToken
  alias Nixstasis.Domain

  describe "devices" do
    @valid_attrs %{mac_address: "AA:BB:CC:DD:EE:FF", product_name: "key"}

    def device_fixture(attrs \\ %{}) do
      {:ok, device} =
        attrs
        |> Enum.into(@valid_attrs)
        |> Devices.create_device()

      device
    end

    test "list_devices/0 returns all devices" do
      device = device_fixture()
      assert [result] = Devices.list_devices()
      assert result.id == device.id
    end

    test "list_devices/1 filters by approval_status" do
      pending =
        device_fixture(%{
          mac_address: "11:11:11:11:11:11",
          product_name: "k1",
          approval_status: :pending
        })

      approved =
        device_fixture(%{
          mac_address: "22:22:22:22:22:22",
          product_name: "k2",
          approval_status: :approved
        })

      rejected =
        device_fixture(%{
          mac_address: "88:88:88:88:88:88",
          product_name: "k3",
          approval_status: :rejected
        })

      assert [res] = Devices.list_devices(filter: %{approval_status: :pending})
      assert res.id == pending.id

      assert [res] = Devices.list_devices(filter: %{approval_status: :approved})
      assert res.id == approved.id

      assert [res] = Devices.list_devices(filter: %{approval_status: "rejected"})
      assert res.id == rejected.id
    end

    test "list_devices/1 does not treat status as an approval filter" do
      pending =
        device_fixture(%{
          mac_address: "99:99:99:99:99:99",
          product_name: "k1",
          approval_status: :pending
        })

      approved =
        device_fixture(%{
          mac_address: "AA:AA:AA:AA:AA:AA",
          product_name: "k2",
          approval_status: :approved
        })

      ids =
        Devices.list_devices(filter: %{status: :pending})
        |> Enum.map(& &1.id)

      assert pending.id in ids
      assert approved.id in ids
    end

    test "create_device/1 broadcasts a sanitized device_created event" do
      Phoenix.PubSub.subscribe(Nixstasis.PubSub, "devices")

      {:ok, device} =
        Devices.create_device(%{
          mac_address: "AB:AB:AB:AB:AB:AB",
          product_name: "k1",
          metadata: %{"future_token" => "secret"}
        })

      assert_receive {:device_created, payload}
      assert payload.id == device.id
      assert payload.approval_status == device.approval_status
      refute Map.has_key?(payload, :metadata)
      refute Map.has_key?(payload, :schema)
    end

    test "list_devices/1 filters by connectivity_status" do
      now = DateTime.utc_now()

      online =
        device_fixture(%{
          mac_address: "55:55:55:55:55:55",
          product_name: "k1",
          last_seen_at: DateTime.add(now, -60, :second)
        })

      offline =
        device_fixture(%{
          mac_address: "66:66:66:66:66:66",
          product_name: "k2",
          last_seen_at: DateTime.add(now, -10, :minute)
        })

      never_seen =
        device_fixture(%{
          mac_address: "77:77:77:77:77:77",
          product_name: "k3",
          last_seen_at: nil
        })

      assert [res] = Devices.list_devices(filter: %{connectivity_status: :online})
      assert res.id == online.id

      offline_ids =
        Devices.list_devices(filter: %{connectivity_status: "offline"})
        |> Enum.map(& &1.id)

      assert offline.id in offline_ids
      assert never_seen.id in offline_ids
      refute online.id in offline_ids
    end

    test "list_devices/1 filters by product and account number" do
      wanted =
        device_fixture(%{
          mac_address: "33:33:33:33:33:33",
          product_name: "alpha",
          account_number: "77777",
          approval_status: :approved
        })

      _other =
        device_fixture(%{
          mac_address: "44:44:44:44:44:44",
          product_name: "beta",
          account_number: "88888",
          approval_status: :approved
        })

      assert [res] =
               Devices.list_devices(filter: %{product: "alpha", account_number: "77777", approval_status: "approved"})

      assert res.id == wanted.id
    end

    test "list_devices/1 composes group and authorization with every existing filter" do
      now = DateTime.utc_now()

      wanted =
        device_fixture(%{
          mac_address: "A1:A1:A1:A1:A1:A1",
          product_name: "alpha",
          account_number: "77777",
          ipv4_address: "10.0.0.1",
          approval_status: :approved,
          last_seen_at: DateTime.add(now, -30, :second)
        })

      unauthorized =
        device_fixture(%{
          mac_address: "A2:A2:A2:A2:A2:A2",
          product_name: "alpha",
          account_number: "77777",
          ipv4_address: "10.0.0.1",
          approval_status: :approved,
          last_seen_at: DateTime.add(now, -30, :second)
        })

      wrong_product =
        device_fixture(%{
          mac_address: "A3:A3:A3:A3:A3:A3",
          product_name: "beta",
          account_number: "77777",
          ipv4_address: "10.0.0.1",
          approval_status: :approved,
          last_seen_at: DateTime.add(now, -30, :second)
        })

      outside_group =
        device_fixture(%{
          mac_address: "A4:A4:A4:A4:A4:A4",
          product_name: "alpha",
          account_number: "77777",
          ipv4_address: "10.0.0.1",
          approval_status: :approved,
          last_seen_at: DateTime.add(now, -30, :second)
        })

      {:ok, group} = Domain.create_device_group(%{name: "Composed"})

      for device <- [wanted, unauthorized, wrong_product] do
        {:ok, _membership} =
          Domain.create_device_group_membership(%{group_id: group.id, device_id: device.id})
      end

      assert [result] =
               Devices.list_devices(
                 authorized_device_ids: MapSet.new([wanted.id, wrong_product.id, outside_group.id]),
                 filter: %{
                   group_id: group.id,
                   approval_status: :approved,
                   connectivity_status: :online,
                   product: "alpha",
                   account_number: "77777",
                   ipv4_address: "10.0.0.1"
                 },
                 search: "77777",
                 sort_by: :mac_address,
                 sort_order: :asc
               )

      assert result.id == wanted.id
      assert Devices.list_devices(filter: %{group_id: Ecto.UUID.generate()}) == []
      assert Devices.list_devices(authorized_device_ids: MapSet.new()) == []
    end

    test "list_devices/1 applies active group membership in one database statement" do
      device = device_fixture(%{mac_address: "A5:A5:A5:A5:A5:A5", product_name: "atomic"})
      {:ok, group} = Domain.create_device_group(%{name: "Atomic filter"})

      {:ok, _membership} =
        Domain.create_device_group_membership(%{group_id: group.id, device_id: device.id})

      handler_id = "group-filter-query-count-#{System.unique_integer([:positive])}"

      :ok =
        :telemetry.attach(
          handler_id,
          [:nixstasis, :repo, :query],
          fn _event, _measurements, _metadata, test_pid -> send(test_pid, :group_filter_query) end,
          self()
        )

      on_exit(fn -> :telemetry.detach(handler_id) end)

      assert [result] = Devices.list_devices(filter: %{group_id: group.id})
      assert result.id == device.id
      assert_receive :group_filter_query
      refute_receive :group_filter_query, 20
    end

    test "list_devices/1 searches by mac_address" do
      match = device_fixture(%{mac_address: "11:22:33:44:55:66", product_name: "k1"})
      _miss = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:FF", product_name: "k2"})

      assert [res] = Devices.list_devices(search: "11:22:33:44:55:66")
      assert res.id == match.id
    end

    test "approve_devices/1 approves multiple devices" do
      d1 =
        device_fixture(%{
          mac_address: "11:11:11:11:11:11",
          product_name: "k1",
          approval_status: :pending
        })

      d2 =
        device_fixture(%{
          mac_address: "22:22:22:22:22:22",
          product_name: "k2",
          approval_status: :pending
        })

      Devices.approve_devices([d1.id, d2.id])

      assert Devices.get_device!(d1.id).approval_status == :approved
      assert Devices.get_device!(d2.id).approval_status == :approved
      assert is_nil(Devices.get_device!(d1.id).api_token_hash)
      assert is_nil(Devices.get_device!(d2.id).api_token_hash)
    end

    test "reject_devices/1 rejects multiple devices" do
      d1 =
        device_fixture(%{
          mac_address: "11:11:11:11:11:11",
          product_name: "k1",
          approval_status: :pending
        })

      d2 =
        device_fixture(%{
          mac_address: "22:22:22:22:22:22",
          product_name: "k2",
          approval_status: :pending
        })

      Devices.reject_devices([d1.id, d2.id])

      assert Devices.get_device!(d1.id).approval_status == :rejected
      assert Devices.get_device!(d2.id).approval_status == :rejected
    end

    test "set_remote_access/2 toggles bounded remote access" do
      device = device_fixture()
      assert {:ok, updated} = Devices.set_remote_access(device, true)
      assert updated.remote_access_requested == true
      assert %DateTime{} = updated.remote_access_expires_at
      assert Devices.remote_access_active?(updated)

      assert {:ok, updated} = Devices.set_remote_access(updated, false)
      assert updated.remote_access_requested == false
      assert is_nil(updated.remote_access_expires_at)
      assert is_nil(updated.remote_access_owner)
      refute Devices.remote_access_active?(updated)
    end

    test "remote-access lease survives manager restart only until its original expiry" do
      device = device_fixture(%{mac_address: "10:20:30:40:50:60"})

      assert {:ok, opened, lease_ref} =
               Devices.open_remote_access_lease(device,
                 owner: self(),
                 audit_owner: "operator@example.invalid",
                 ttl_ms: 1_500
               )

      original_expiry = opened.remote_access_expires_at
      token = FrpsToken.for_heartbeat(opened)
      assert is_binary(token)
      assert opened.remote_access_owner == "operator@example.invalid"
      assert Devices.remote_access_lease_active?(lease_ref)

      restart_remote_access_leases!()
      Devices.sync_remote_access_leases()

      restored = Devices.get_device!(device.id)
      assert restored.remote_access_requested
      assert restored.remote_access_expires_at == original_expiry
      assert restored.remote_access_owner == "operator@example.invalid"
      assert Devices.remote_access_active?(restored)
      assert Devices.remote_access_lease_active?(lease_ref)

      assert eventually(fn ->
               refreshed = Devices.get_device!(device.id)
               not refreshed.remote_access_requested and is_nil(refreshed.remote_access_expires_at)
             end)

      assert {:error, :expired} = FrpsToken.verify(token)
    end

    test "restart never recreates authorization from a stale device projection" do
      device = device_fixture(%{mac_address: "10:20:30:40:50:61"})
      assert {:ok, opened} = Devices.set_remote_access(device, true)

      Repo.delete_all(from(l in Nixstasis.Devices.RemoteAccessLease, where: l.device_id == ^opened.id))

      expired = Devices.get_device!(device.id)
      assert expired.remote_access_requested
      refute Devices.remote_access_active?(expired)
      assert is_nil(FrpsToken.for_heartbeat(expired))

      restart_remote_access_leases!()
      Devices.sync_remote_access_leases()

      refreshed = Devices.get_device!(device.id)
      refute refreshed.remote_access_requested
      assert is_nil(refreshed.remote_access_expires_at)
      refute Devices.remote_access_active?(refreshed)
    end

    test "set_remote_access/3 stores a validated route profile" do
      device = device_fixture()

      assert {:ok, updated} = Devices.set_remote_access(device, true, "bootstrap")
      assert updated.remote_access_requested == true
      assert updated.remote_access_profile == "bootstrap"

      assert {:ok, updated} = Devices.set_remote_access(updated, false)
      assert updated.remote_access_profile == "bootstrap"
    end

    test "set_remote_access/3 rejects unsafe route profile names" do
      device = device_fixture()

      assert {:error, :invalid_remote_access_profile} =
               Devices.set_remote_access(device, true, "../frpc.toml")
    end

    test "device re-registration preserves the operator-selected route profile" do
      device = device_fixture(%{mac_address: "02:00:00:00:00:11"})
      assert {:ok, device} = Devices.set_remote_access_profile(device, "bootstrap")

      assert {:ok, re_registered} =
               Devices.register_device(%{mac_address: device.mac_address, product_name: "key-v2"})

      assert re_registered.id == device.id
      assert re_registered.remote_access_profile == "bootstrap"
    end

    test "issue_device_token/1 stores only a non-plaintext token hash" do
      device = device_fixture(%{approval_status: :approved})

      assert {:ok, updated, token} = Devices.issue_device_token(device)
      assert is_binary(token)
      assert updated.api_token_hash != token
      assert byte_size(updated.api_token_hash) == 64
      assert Devices.authenticate_device(updated, token) == :ok
      assert Devices.authenticate_device(updated, "wrong") == {:error, :invalid_token}
    end

    test "create_device/1 does not accept api_token_hash" do
      assert {:error, _reason} =
               Devices.create_device(%{
                 mac_address: "77:77:77:77:77:77",
                 api_token_hash: String.duplicate("a", 64)
               })
    end

    test "update_device/2 does not accept api_token_hash" do
      device = device_fixture(%{mac_address: "88:88:88:88:88:88", approval_status: :approved})

      assert {:error, _reason} = Devices.update_device(device, %{api_token_hash: String.duplicate("b", 64)})
      assert is_nil(Devices.get_device!(device.id).api_token_hash)
    end

    test "update_device/2 rejects approval status regressions" do
      rejected = device_fixture(%{mac_address: "88:88:88:88:88:89", approval_status: :rejected})

      assert {:error, %Ash.Error.Invalid{}} =
               Devices.update_device(rejected, %{approval_status: :pending})

      assert Devices.get_device!(rejected.id).approval_status == :rejected
    end

    test "approve_device/1 preserves a public enrollment proof until credential exchange" do
      attrs = %{
        "mac_address" => "89:89:89:89:89:89",
        "product_name" => "public-device",
        "registration_token" => String.duplicate("p", 43),
        "schema_definition" => %{
          "product" => "public-device",
          "type" => "object",
          "properties" => %{}
        }
      }

      assert {:ok, %{data: data}} = Devices.register_runtime_device(attrs)
      assert is_binary(data.registration_token)

      pending = Devices.get_device!(data.id)
      enrollment_hash = pending.api_token_hash
      assert is_binary(enrollment_hash)

      assert {:ok, approved} = Devices.approve_device(pending)
      assert approved.api_token_hash == enrollment_hash
    end

    test "approve_device/1 forces secure registration before runtime auth" do
      pending = device_fixture(%{approval_status: :pending})

      assert {:ok, approved} = Devices.approve_device(pending)
      assert approved.approval_status == :approved
      assert is_nil(approved.api_token_hash)
      assert Devices.authenticate_device(approved, "token") == {:error, :missing_token}
    end

    test "register_public_device/1 returns a proof usable for re-registration" do
      attrs = %{
        "mac_address" => "AA:BB:CC:DD:EE:A0",
        "product_name" => "public-thermostat",
        "schema_definition" => %{
          "product" => "public-thermostat",
          "type" => "object",
          "properties" => %{}
        }
      }

      pending =
        device_fixture(%{mac_address: attrs["mac_address"], product_name: attrs["product_name"]})

      assert {:ok, device, registration_token} = Devices.register_public_device(attrs)
      assert device.id == pending.id
      assert is_binary(registration_token) and registration_token != ""
      assert device.api_token_hash != registration_token
      assert Devices.get_device!(device.id).api_token_hash == device.api_token_hash

      assert {:error, :forbidden} = Devices.register_public_device(attrs)

      assert {:error, :forbidden} =
               Devices.register_public_device(Map.put(attrs, "registration_token", "invalid-token"))

      assert {:ok, registered_again, nil} =
               Devices.register_public_device(Map.put(attrs, "registration_token", registration_token))

      assert registered_again.id == device.id
      assert registered_again.api_token_hash == device.api_token_hash
    end

    test "register_public_device/1 rejects a stale empty-slot claim without overwriting the winner" do
      attrs = %{
        "mac_address" => "AA:BB:CC:DD:EE:A6",
        "product_name" => "public-thermostat",
        "schema_definition" => %{
          "product" => "public-thermostat",
          "type" => "object",
          "properties" => %{}
        },
        "metadata" => %{"request" => "winner"}
      }

      pending = device_fixture(%{mac_address: attrs["mac_address"]})
      assert is_nil(pending.api_token_hash)
      Phoenix.PubSub.subscribe(Nixstasis.PubSub, "devices")
      handler_id = "registration-claim-#{System.unique_integer([:positive])}"
      test_pid = self()

      # Complete the competing request after the loser has read the empty slot,
      # but before it resumes with that stale device snapshot.
      :ok =
        :telemetry.attach(
          handler_id,
          [:nixstasis, :repo, :query],
          fn _event, _measurements, metadata, _config ->
            if self() == test_pid and metadata.source == "devices" and
                 String.starts_with?(metadata.query, "SELECT") do
              :telemetry.detach(handler_id)
              send(test_pid, {:winning_registration, Devices.register_public_device(attrs)})
            end
          end,
          nil
        )

      on_exit(fn -> :telemetry.detach(handler_id) end)

      assert {:error, :forbidden} =
               Devices.register_public_device(Map.put(attrs, "metadata", %{"request" => "loser"}))

      assert_receive {:winning_registration, {:ok, winner, proof}}
      assert winner.id == pending.id
      assert is_binary(proof) and proof != ""
      persisted = Devices.get_device!(pending.id)
      assert persisted.api_token_hash == winner.api_token_hash
      assert persisted.metadata == %{"request" => "winner"}
      assert_receive {:device_registered, %{id: id}}
      assert id == pending.id
      refute_receive {:device_registered, _}

      assert {:ok, registered_again, nil} =
               Devices.register_public_device(Map.put(attrs, "registration_token", proof))

      assert registered_again.api_token_hash == winner.api_token_hash
    end

    test "register_public_device/1 rolls back the token claim when the attribute update fails" do
      attrs = %{
        "mac_address" => "AA:BB:CC:DD:EE:A7",
        "product_name" => "public-thermostat",
        "schema_definition" => %{
          "product" => "public-thermostat",
          "type" => "object",
          "properties" => %{}
        }
      }

      pending = device_fixture(%{mac_address: attrs["mac_address"]})
      Phoenix.PubSub.subscribe(Nixstasis.PubSub, "devices")

      assert {:error, %Ash.Error.Invalid{}} =
               Devices.register_public_device(Map.put(attrs, "last_seen_at", "invalid"))

      assert is_nil(Devices.get_device!(pending.id).api_token_hash)
      refute_receive {:device_registered, _}
      assert {:ok, registered, proof} = Devices.register_public_device(attrs)
      assert registered.id == pending.id
      assert is_binary(proof) and proof != ""
    end

    test "register_public_device/1 rejects missing schema" do
      assert {:error, %Ash.Error.Invalid{} = error} =
               Devices.register_public_device(%{
                 "mac_address" => "AA:BB:CC:DD:EE:A1",
                 "product_name" => "public-thermostat"
               })

      assert Exception.message(error) =~ "product"
    end

    test "register_public_device/1 rejects nil schema" do
      assert {:error, %Ash.Error.Invalid{} = error} =
               Devices.register_public_device(%{
                 "mac_address" => "AA:BB:CC:DD:EE:A2",
                 "product_name" => "public-thermostat",
                 "schema_definition" => nil
               })

      assert Exception.message(error) =~ "product"
    end

    test "register_public_device/1 rejects empty schema" do
      assert {:error, %Ash.Error.Invalid{} = error} =
               Devices.register_public_device(%{
                 "mac_address" => "AA:BB:CC:DD:EE:A3",
                 "product_name" => "public-thermostat",
                 "schema_definition" => %{}
               })

      assert Exception.message(error) =~ "product"
    end

    test "register_device/1 still allows internal registration without schema" do
      assert {:ok, device} =
               Devices.register_device(%{
                 "mac_address" => "AA:BB:CC:DD:EE:A4",
                 "product_name" => "internal-thermostat"
               })

      assert device.product_name == "internal-thermostat"
      assert device.schema == %{}
    end

    test "register_device/1 preserves existing ids when devices re-register" do
      assert {:ok, device} =
               Devices.register_device(%{
                 "mac_address" => "AA:BB:CC:DD:EE:A5",
                 "product_name" => "initial-product"
               })

      assert {:ok, _event} =
               Domain.create_telemetry_event(%{
                 device_id: device.id,
                 payload: %{},
                 timestamp: DateTime.utc_now() |> DateTime.truncate(:second)
               })

      assert {:ok, registered_again} =
               Devices.register_device(%{
                 "mac_address" => "AA:BB:CC:DD:EE:A5",
                 "product_name" => "updated-product"
               })

      assert registered_again.id == device.id
      assert registered_again.product_name == "updated-product"
    end
  end

  describe "command queue boundaries" do
    test "pop_pending_commands/1 claims at most the per-poll limit" do
      device = device_fixture(%{mac_address: "55:55:55:55:55:55", approval_status: :approved})

      for index <- 1..55 do
        {:ok, _command} = Devices.queue_command(device, %{"id" => index})
      end

      commands = Devices.pop_pending_commands(device)

      assert length(commands) == 50
    end

    test "acknowledge_command_results/2 ignores malformed IDs and continues" do
      device = device_fixture(%{mac_address: "66:66:66:66:66:66", approval_status: :approved})
      {:ok, command} = Devices.queue_command(device, %{"id" => 1})

      assert {:ok, 1} =
               Devices.acknowledge_command_results(device, [
                 %{"command_id" => "not-a-command", "status" => "OK"},
                 %{"command_id" => command.id, "status" => "OK"}
               ])
    end

    test "command_result_status/2 distinguishes successful and failed acknowledgements" do
      device = device_fixture(%{mac_address: "77:66:66:66:66:66", approval_status: :approved})
      {:ok, ok_command} = Devices.queue_command(device, %{"id" => 1})
      {:ok, failed_command} = Devices.queue_command(device, %{"id" => 2})

      assert Devices.command_result_status(device.id, ok_command.id) == :pending

      assert {:ok, 2} =
               Devices.acknowledge_command_results(device, [
                 %{"command_id" => ok_command.id, "status" => "OK"},
                 %{"command_id" => failed_command.id, "status" => "FAILED", "error" => "missing public key"}
               ])

      assert Devices.command_result_status(device.id, ok_command.id) == :ok
      assert Devices.command_result_status(device.id, failed_command.id) == :failed
    end
  end

  describe "terminal_authorization_status/3" do
    test "binds authorization status to the command type and session ref" do
      device = device_fixture(%{mac_address: "78:78:78:78:78:78", approval_status: :approved})
      session_ref = Ecto.UUID.generate()

      payload = %{
        "type" => "ssh_authorize",
        "payload" => %{
          "content_type" => "application/vnd.nixstasis.ssh-authorize+json;version=1",
          "name" => session_ref,
          "data" => Jason.encode!(%{"session_ref" => session_ref})
        }
      }

      {:ok, command} = Devices.queue_command(device, payload)
      assert Devices.terminal_authorization_status(device.id, command.id, session_ref) == {:ok, :pending}

      assert Devices.terminal_authorization_status(device.id, command.id, Ecto.UUID.generate()) ==
               {:error, :session_mismatch}

      assert {:ok, 1} =
               Devices.acknowledge_command_results(device, [
                 %{"command_id" => command.id, "status" => "OK"}
               ])

      assert Devices.terminal_authorization_status(device.id, command.id, session_ref) == {:ok, :ok}

      assert Devices.terminal_authorization_status(device.id, "not-a-uuid", session_ref) ==
               {:error, :invalid_command_id}

      assert Devices.terminal_authorization_status(device.id, nil, session_ref) ==
               {:error, :missing_command_id}
    end

    test "rejects a non-ssh authorization command" do
      device = device_fixture(%{mac_address: "79:79:79:79:79:79", approval_status: :approved})
      {:ok, command} = Devices.queue_command(device, %{"type" => "diagnostic"})

      assert Devices.terminal_authorization_status(device.id, command.id, Ecto.UUID.generate()) ==
               {:error, :invalid_command_type}
    end
  end

  describe "policy retry" do
    test "queues apply_command_policy and supersedes older queued policy commands" do
      device = device_fixture(%{mac_address: "71:71:71:71:71:71", approval_status: :approved})

      {:ok, old_assignment} =
        Domain.create_command_policy_assignment(%{
          device_id: device.id,
          revision: 1,
          version: "policy-1",
          resolved_policy: %{"commands" => %{"df" => "/usr/bin/df"}}
        })

      assert {:ok, _} = Nixstasis.CommandAllowlists.retry_assignment(device.id, old_assignment.id)

      {:ok, new_assignment} =
        Domain.create_command_policy_assignment(%{
          device_id: device.id,
          revision: 2,
          version: "policy-2",
          resolved_policy: %{"commands" => %{"df" => "/usr/bin/df", "ip" => "/usr/sbin/ip"}}
        })

      assert {:ok, _} = Nixstasis.CommandAllowlists.retry_assignment(device.id, new_assignment.id)
      assert {:error, :stale_assignment} = Nixstasis.CommandAllowlists.retry_assignment(device.id, old_assignment.id)

      [command] = Devices.pop_pending_commands(device)
      assert command.command_payload["type"] == "apply_command_policy"
      assert command.command_payload["payload_ref"] == new_assignment.id
      refute command.command_payload["payload_ref"] == old_assignment.id
    end
  end

  describe "SSH host key trust" do
    @host_key_a "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    @host_key_b "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB"

    test "first authenticated heartbeat host key is enrolled as trusted" do
      device = device_fixture(%{mac_address: "75:75:75:75:75:75", approval_status: :approved})

      assert {:ok, enrolled} = Devices.record_ssh_host_key(device, @host_key_a)
      assert enrolled.ssh_host_key == @host_key_a
      assert is_nil(enrolled.ssh_host_key_pending)
      assert %DateTime{} = enrolled.ssh_host_key_trusted_at
      assert enrolled.ssh_host_key_trusted_by == "device-heartbeat:#{device.id}"
    end

    test "changed host key is held pending and cannot replace the trusted key" do
      device = device_fixture(%{mac_address: "76:76:76:76:76:76", approval_status: :approved})
      {:ok, enrolled} = Devices.record_ssh_host_key(device, @host_key_a)

      assert {:ok, changed} = Devices.record_ssh_host_key(enrolled, @host_key_b)
      assert changed.ssh_host_key == @host_key_a
      assert changed.ssh_host_key_pending == @host_key_b
    end

    test "operator recovery explicitly accepts a pending host key and records the previous fingerprint" do
      device = device_fixture(%{mac_address: "77:77:77:77:77:77", approval_status: :approved})
      {:ok, enrolled} = Devices.record_ssh_host_key(device, @host_key_a)
      {:ok, changed} = Devices.record_ssh_host_key(enrolled, @host_key_b)
      previous_fingerprint = Devices.ssh_host_key_fingerprint(@host_key_a)

      assert {:ok, trusted} =
               Devices.accept_pending_ssh_host_key(
                 changed,
                 "operator:test@example.com",
                 Devices.ssh_host_key_fingerprint(@host_key_b)
               )

      assert trusted.ssh_host_key == @host_key_b
      assert is_nil(trusted.ssh_host_key_pending)
      assert trusted.ssh_host_key_previous_fingerprint == previous_fingerprint
      assert trusted.ssh_host_key_trusted_by == "operator:test@example.com"
    end

    test "recovery rejects a fingerprint other than the one reviewed" do
      device = device_fixture()
      {:ok, enrolled} = Devices.record_ssh_host_key(device, @host_key_a)
      {:ok, changed} = Devices.record_ssh_host_key(enrolled, @host_key_b)

      for fingerprint <- [nil, "", Devices.ssh_host_key_fingerprint(@host_key_a)] do
        assert {:error, :ssh_host_key_changed} =
                 Devices.accept_pending_ssh_host_key(changed, "operator:test", fingerprint)
      end

      assert Devices.get_device!(device.id).ssh_host_key == @host_key_a
      assert Devices.get_device!(device.id).ssh_host_key_pending == @host_key_b
    end

    test "recovery cannot promote a pending key removed after review" do
      device = device_fixture()
      {:ok, enrolled} = Devices.record_ssh_host_key(device, @host_key_a)
      {:ok, changed} = Devices.record_ssh_host_key(enrolled, @host_key_b)
      {:ok, _restored} = Devices.record_ssh_host_key(changed, @host_key_a)

      assert {:error, :ssh_host_key_changed} =
               Devices.accept_pending_ssh_host_key(
                 changed,
                 "operator:test",
                 Devices.ssh_host_key_fingerprint(@host_key_b)
               )

      assert Devices.get_device!(device.id).ssh_host_key == @host_key_a
      assert is_nil(Devices.get_device!(device.id).ssh_host_key_pending)
    end

    test "recovery cannot promote a different pending key after review" do
      device = device_fixture()
      {:ok, enrolled} = Devices.record_ssh_host_key(device, @host_key_a)
      {:ok, changed} = Devices.record_ssh_host_key(enrolled, @host_key_b)
      replacement = "ssh-ed25519 " <> Base.encode64(<<11::32, "ssh-ed25519", 32::32, 2::256>>)
      {:ok, _replaced} = Devices.record_ssh_host_key(changed, replacement)

      assert {:error, :ssh_host_key_changed} =
               Devices.accept_pending_ssh_host_key(
                 changed,
                 "operator:test",
                 Devices.ssh_host_key_fingerprint(@host_key_b)
               )

      assert Devices.get_device!(device.id).ssh_host_key == @host_key_a
      assert Devices.get_device!(device.id).ssh_host_key_pending == replacement
      assert {:error, :ssh_host_key_changed} = Devices.record_ssh_host_key(changed, @host_key_a)
    end

    test "a competing enrollment cannot overwrite the first trusted key" do
      device = device_fixture()
      {:ok, enrolled} = Devices.record_ssh_host_key(device, @host_key_a)

      assert {:error, :ssh_host_key_changed} = Devices.record_ssh_host_key(device, @host_key_b)
      assert Devices.get_device!(device.id).ssh_host_key == enrolled.ssh_host_key
    end

    test "a stale heartbeat cannot overwrite an operator trust decision" do
      device = device_fixture()
      {:ok, enrolled} = Devices.record_ssh_host_key(device, @host_key_a)
      {:ok, changed} = Devices.record_ssh_host_key(enrolled, @host_key_b)

      {:ok, trusted} =
        Devices.accept_pending_ssh_host_key(changed, "operator:test", Devices.ssh_host_key_fingerprint(@host_key_b))

      assert {:error, :ssh_host_key_changed} = Devices.record_ssh_host_key(changed, @host_key_a)

      assert {:error, :ssh_host_key_changed} =
               Devices.accept_pending_ssh_host_key(
                 changed,
                 "operator:other",
                 Devices.ssh_host_key_fingerprint(@host_key_b)
               )

      current = Devices.get_device!(device.id)
      assert current.ssh_host_key == trusted.ssh_host_key
      assert current.ssh_host_key_trusted_by == "operator:test"
      assert is_nil(current.ssh_host_key_pending)
    end

    test "return to the trusted host key clears a stale pending mismatch" do
      device = device_fixture(%{mac_address: "78:78:78:78:78:78", approval_status: :approved})
      {:ok, enrolled} = Devices.record_ssh_host_key(device, @host_key_a)
      {:ok, changed} = Devices.record_ssh_host_key(enrolled, @host_key_b)

      assert {:ok, restored} = Devices.record_ssh_host_key(changed, @host_key_a)
      assert restored.ssh_host_key == @host_key_a
      assert is_nil(restored.ssh_host_key_pending)
    end
  end

  describe "queue_terminal_revoke/2" do
    test "returns :ok for empty session_ref without queuing anything" do
      device = device_fixture(%{mac_address: "70:70:70:70:70:70", approval_status: :approved})

      assert :ok = Devices.queue_terminal_revoke(device, "")

      assert [] = Devices.pop_pending_commands(device)
    end

    test "queues an ssh_revoke command" do
      device = device_fixture(%{mac_address: "72:72:72:72:72:72", approval_status: :approved})

      assert :ok = Devices.queue_terminal_revoke(device, "session-abc")

      [command] = Devices.pop_pending_commands(device)
      assert command.command_payload["type"] == "ssh_revoke"

      payload = command.command_payload["payload"]
      assert payload["name"] == "session-abc"
      assert payload["content_type"] == "application/vnd.nixstasis.ssh-revoke+json;version=1"

      assert %{"session_ref" => "session-abc"} = Jason.decode!(payload["data"])
    end

    test "does not queue duplicate revokes for a known session ref" do
      device = device_fixture(%{mac_address: "74:74:74:74:74:74", approval_status: :approved})

      assert :ok = Devices.queue_terminal_revoke(device, "session-deduplicated")
      assert :ok = Devices.queue_terminal_revoke(device, "session-deduplicated")

      commands = Devices.pop_pending_commands(device)
      assert length(commands) == 1
      assert hd(commands).command_payload["type"] == "ssh_revoke"
    end

    test "logs queue failures without blocking terminal cleanup" do
      device = device_fixture(%{mac_address: "73:73:73:73:73:73", approval_status: :approved})
      missing_device = %{device | id: Ecto.UUID.generate()}

      log =
        capture_log(fn ->
          assert :ok = Devices.queue_terminal_revoke(missing_device, "session-missing")
        end)

      assert log =~ "failed to queue terminal revoke for device #{missing_device.id}"
    end
  end

  defp restart_remote_access_leases! do
    :ok = Supervisor.terminate_child(Nixstasis.Supervisor, Devices.RemoteAccessLeases)
    {:ok, _} = Supervisor.restart_child(Nixstasis.Supervisor, Devices.RemoteAccessLeases)
  end

  defp eventually(fun, attempts \\ 100)

  defp eventually(fun, attempts) when attempts > 0 do
    if fun.() do
      true
    else
      Process.sleep(20)
      eventually(fun, attempts - 1)
    end
  end

  defp eventually(_fun, 0), do: false
end
