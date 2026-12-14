defmodule NixstasisWeb.HeartbeatControllerTest do
  use NixstasisWeb.ConnCase

  require Ash.Query

  alias Nixstasis.Devices
  alias Nixstasis.Devices.FrpsToken
  alias Nixstasis.Domain
  alias Nixstasis.Monitoring
  alias Nixstasis.Monitoring.Telemetry
  alias Nixstasis.Monitoring.TelemetryLimits

  setup do
    {:ok, device} =
      Devices.register_device(%{mac_address: "AA:BB:CC:DD:EE:FF", product_name: "P1"})

    # Need to approve it
    {:ok, approved} = Devices.approve_device(device)
    {:ok, approved, token} = Devices.issue_device_token(approved)
    %{device: approved, token: token}
  end

  test "POST /api/v1/devices/:id/heartbeat rejects query-string credentials", %{
    conn: conn,
    device: device,
    token: token
  } do
    conn = post(conn, ~p"/api/v1/devices/#{device.id}/heartbeat?api_key=#{token}", %{})

    assert %{"error" => %{"code" => "missing_api_key"}} = json_response(conn, 401)
  end

  test "POST /api/v1/devices/:id/heartbeat updates last_seen and returns commands", %{
    conn: conn,
    device: device,
    token: token
  } do
    # Queue a command
    {:ok, _} = Devices.queue_command(device, %{"cmd" => "update"})

    payload = %{"scripts" => %{"disk" => %{"data" => %{"usage_pct" => 73.2}}}}
    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", payload)

    assert %{"commands" => [command]} = data = json_response(conn, 200)["data"]
    refute Map.has_key?(data, "remote_access_token")
    refute Map.has_key?(data, "remote_access_requested")
    assert command["payload"] == %{"cmd" => "update"}
    assert command["command_id"]
    assert command["type"] == "unknown"
    assert {:ok, _} = validate_command(command)
    assert {:error, _} = validate_command(Map.put(command, "type", "typo"))

    # Verify last_seen updated
    updated = Devices.get_device!(device.id)
    refute is_nil(updated.last_seen_at)

    telemetry =
      Telemetry
      |> Ash.Query.filter(device_id == ^device.id)
      |> Ash.read!(domain: Domain)

    assert length(telemetry) == 1
    assert hd(telemetry).payload["scripts"]["disk"]["data"]["usage_pct"] == 73.2
  end

  test "NULs in script output preserve distinct keys, neighboring reports and command delivery", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, queued} = Devices.queue_command(device, %{"type" => "list_scripts"})
    output = %{"a\0b" => ["A\0B"], "a\\u0000b" => "literal", "a�b" => "replacement"}
    payload = %{"telemetry" => %{"scripts" => %{"sample" => output, "healthy" => 42}}}

    conn =
      conn
      |> put_device_bearer(token)
      |> put_req_header("content-type", "application/json")
      |> post(~p"/api/v1/devices/#{device.id}/heartbeat", Jason.encode!(payload))

    assert [%{"command_id" => id}] = json_response(conn, 200)["data"]["commands"]
    assert id == queued.id
    assert [%{payload: %{"scripts" => %{"healthy" => 42, "sample" => stored}}}] = Domain.list_telemetry_events!()
    assert stored == %{"a\\u0000b" => ["A�B"], "a\\\\u0000b" => "literal", "a�b" => "replacement"}
  end

  test "oversized telemetry is rejected before heartbeat side effects", %{
    conn: conn,
    device: device,
    token: token
  } do
    stale_at = DateTime.utc_now() |> DateTime.add(-20, :minute) |> DateTime.truncate(:second)
    {:ok, device} = Devices.update_device(device, %{last_seen_at: stale_at})

    result = Monitoring.check_offline_devices(window_minutes: 10)
    assert result.status == :success
    assert [%{status: :active} = offline_alert] = Domain.list_alerts!()

    {:ok, queued_command} = Devices.queue_command(device, %{"cmd" => "update"})
    limits = TelemetryLimits.limits()

    conn =
      post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{
        "telemetry" => %{"blob" => String.duplicate("x", limits.max_string_bytes + 1)}
      })

    assert %{
             "error" => %{
               "code" => "telemetry_limits_exceeded",
               "message" => "Telemetry exceeds the accepted persistence limits"
             }
           } = json_response(conn, 413)

    unchanged = Devices.get_device!(device.id)
    assert unchanged.last_seen_at == stale_at

    telemetry =
      Telemetry
      |> Ash.Query.filter(device_id == ^device.id)
      |> Ash.read!(domain: Domain)

    assert telemetry == []

    alert = Enum.find(Domain.list_alerts!(), &(&1.id == offline_alert.id))
    assert alert.status == :active

    pending = Enum.find(Domain.list_pending_commands!(), &(&1.id == queued_command.id))
    assert pending.status == :queued
  end

  test "POST /api/v1/devices/:id/heartbeat returns ssh_authorize public key at top level", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, _} = Devices.queue_command(device, %{"type" => "ssh_authorize", "public_key" => "ssh-ed25519 test"})

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{"commands" => [command]} = json_response(conn, 200)["data"]
    assert command["type"] == "ssh_authorize"
    assert command["public_key"] == "ssh-ed25519 test"
    assert command["payload"] == %{"public_key" => "ssh-ed25519 test", "type" => "ssh_authorize"}
  end

  test "a paused heartbeat records telemetry and leaves commands queued", %{conn: conn, device: device, token: token} do
    {:ok, queued} = Devices.queue_command(device, %{"type" => "list_scripts"})

    heartbeat = fn payload ->
      conn
      |> put_device_bearer(token)
      |> post(~p"/api/v1/devices/#{device.id}/heartbeat", payload)
      |> json_response(200)
      |> get_in(["data", "commands"])
    end

    assert heartbeat.(%{"pause_commands" => true, "sample" => 42}) == []
    assert Devices.get_device!(device.id).last_seen_at
    events = Telemetry |> Ash.Query.filter(device_id == ^device.id) |> Ash.read!(domain: Domain)
    assert Enum.map(events, & &1.payload) == [%{"sample" => 42}]
    assert [%{"command_id" => id}] = heartbeat.(%{})
    assert id == queued.id
    assert heartbeat.(%{}) == []
  end

  defp validate_command(command) do
    spec =
      Path.expand("../../../../../website/docs/reference/openapi/device-api.yaml", __DIR__)
      |> YamlElixir.read_from_file!()
      |> OpenApiSpex.OpenApi.Decode.decode()

    OpenApiSpex.cast_value(command, spec.components.schemas["CommandRequest"])
  end

  test "heartbeat schema distinguishes inline policy and SSH payloads", %{conn: conn, device: device, token: token} do
    {:ok, _} = Nixstasis.CommandAllowlists.queue_revoke_all(device.id)
    :ok = Devices.queue_terminal_revoke(device, Ecto.UUID.generate())
    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})
    commands = Map.new(json_response(conn, 200)["data"]["commands"], &{&1["type"], &1})
    policy = Map.fetch!(commands, "apply_command_policy")
    revoke = Map.fetch!(commands, "ssh_revoke")
    assert policy["payload"]["name"] == "policy-1"
    assert {:ok, _} = validate_command(policy)
    assert {:ok, _} = validate_command(revoke)
    assert {:error, _} = validate_command(Map.put(revoke, "payload", policy["payload"]))
    assert {:error, _} = validate_command(Map.put(policy, "payload", revoke["payload"]))
    assert {:error, _} = validate_command(put_in(revoke, ["payload", "name"], "policy-1"))
  end

  test "heartbeat keeps inline payload when payload_ref is present", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, _} =
      Devices.queue_command(device, %{
        "type" => "run_script",
        "payload_ref" => "test-run-id",
        "payload" => %{
          "content_type" => "text/x-stary",
          "name" => "script",
          "data" => "---\nname: script\nschema:\n  type: object\n---\ndef main():\n    return {}\n"
        }
      })

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{"commands" => [command]} = json_response(conn, 200)["data"]
    assert {:ok, _} = validate_command(command)
    assert command["payload_ref"] == "test-run-id"
    assert command["payload"]["content_type"] == "text/x-stary"
    assert command["payload"]["data"] =~ "def main"
  end

  test "heartbeat defers oversized command policy payloads behind payload_ref", %{
    conn: conn,
    device: device,
    token: token
  } do
    commands =
      1..250
      |> Map.new(fn index -> {"cmd#{index}", "/usr/bin/tool#{index}"} end)

    {:ok, assignment} =
      Domain.create_command_policy_assignment(%{
        device_id: device.id,
        revision: 7,
        version: "policy-large",
        resolved_policy: %{"commands" => commands}
      })

    assert {:ok, _} = Nixstasis.CommandAllowlists.retry_assignment(assignment.device_id, assignment.id)

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{"commands" => [command]} = json_response(conn, 200)["data"]
    assert {:ok, _} = validate_command(command)
    assert command["type"] == "apply_command_policy"
    assert command["payload_ref"] == assignment.id
    refute Map.has_key?(command, "payload")
  end

  test "heartbeat includes command inventory probe manifest", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, command} =
      Domain.create_command_catalog_command(%{
        name: "df",
        display_name: "Disk free",
        category_slugs: ["diagnostics"],
        active: true
      })

    {:ok, _mapping} =
      Domain.create_command_catalog_mapping(%{
        catalog_command_id: command.id,
        os_family: "debian",
        package_manager: "apt",
        package_name: "coreutils",
        command_path: "/usr/bin/df"
      })

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{"command_inventory_probe" => probe} = json_response(conn, 200)["data"]
    assert probe["catalog_version"] == "catalog-v1"
    assert "coreutils" in probe["package_names"]
    assert Enum.any?(probe["command_probes"], &(&1["name"] == "df" and &1["command_path"] == "/usr/bin/df"))
  end

  test "heartbeat persists command inventory outside telemetry", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, command} =
      Domain.create_command_catalog_command(%{
        name: "df",
        display_name: "Disk free",
        category_slugs: ["diagnostics"],
        active: true
      })

    {:ok, _mapping} =
      Domain.create_command_catalog_mapping(%{
        catalog_command_id: command.id,
        os_family: "debian",
        package_manager: "apt",
        package_name: "coreutils",
        command_path: "/usr/bin/df"
      })

    future_observed_at = DateTime.utc_now() |> DateTime.add(3600, :second) |> DateTime.truncate(:second)

    payload = %{
      "telemetry" => %{
        "scripts" => %{"disk" => %{"data" => %{"usage_pct" => 73.2}}},
        "command_inventory" => %{"packages" => %{"leak" => true}}
      },
      "command_inventory" => %{
        "schema_version" => 1,
        "probe_catalog_version" => "catalog-v1",
        "observed_at" => future_observed_at,
        "architecture" => "x86_64",
        "package_manager" => "apt",
        "os_release" => %{"ID" => "ubuntu", "ID_LIKE" => "debian", "UNTRUSTED" => "ignored"},
        "packages" => %{"coreutils" => %{"installed" => true}, "client-only" => %{"installed" => true}},
        "commands" => %{"df" => %{"path" => "/usr/bin/df"}, "evil" => %{"path" => "/bin/sh"}}
      }
    }

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", payload)
    assert json_response(conn, 200)["data"]

    snapshots = Domain.list_device_command_inventory_snapshots() |> elem(1)
    assert [snapshot] = Enum.filter(snapshots, &(&1.device_id == device.id))
    assert snapshot.probe_catalog_version == "catalog-v1"
    assert DateTime.compare(snapshot.observed_at, future_observed_at) == :lt
    assert snapshot.os_family == "debian"
    assert snapshot.packages == %{"coreutils" => %{"installed" => true}}
    assert snapshot.commands == %{"df" => %{"path" => "/usr/bin/df"}}

    telemetry =
      Telemetry
      |> Ash.Query.filter(device_id == ^device.id)
      |> Ash.read!(domain: Domain)

    refute Map.has_key?(hd(telemetry).payload, "command_inventory")
  end

  test "malformed command inventory does not block heartbeat commands", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, _} = Devices.queue_command(device, %{"cmd" => "update"})

    conn =
      post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{
        "command_inventory" => %{
          "schema_version" => "bad",
          "probe_catalog_version" => "catalog-v1"
        }
      })

    assert %{"commands" => [command]} = json_response(conn, 200)["data"]
    assert command["payload"] == %{"cmd" => "update"}

    snapshots = Domain.list_device_command_inventory_snapshots() |> elem(1)
    refute Enum.any?(snapshots, &(&1.device_id == device.id))
  end

  test "heartbeat omits remote_access_token when remote access is not requested", %{
    conn: conn,
    device: device,
    token: token
  } do
    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    data = json_response(conn, 200)["data"]

    refute Map.has_key?(data, "remote_access_token")
    refute Map.has_key?(data, "remote_access_profile")
    refute Map.has_key?(data, "remote_access_expires_at_ms")
    refute Map.has_key?(data, "remote_access_requested")
  end

  test "heartbeat issues a signed device-bound remote access credential", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, device} = Devices.set_remote_access(device, true)
    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{
             "remote_access_token" => remote_access_token,
             "remote_access_profile" => %{"name" => "default", "version" => 1}
           } = data = json_response(conn, 200)["data"]

    assert {:ok,
            %{
              "device_id" => device_id,
              "device_name" => device_name,
              "expires_at_ms" => expires_at_ms,
              "profile" => "default"
            }} = FrpsToken.verify(remote_access_token)

    assert data["remote_access_expires_at_ms"] == expires_at_ms
    assert expires_at_ms == DateTime.to_unix(device.remote_access_expires_at, :millisecond)
    assert device_id == to_string(device.id)
    assert device_name == FrpsToken.device_name(device.id)
    refute remote_access_token == System.get_env("FRPS_AUTH_TOKEN")
    refute Map.has_key?(data, "remote_access_requested")
  end

  test "heartbeat binds an operator-selected profile into the FRP credential", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, device} = Devices.set_remote_access(device, true, "bootstrap")
    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{
             "remote_access_token" => remote_access_token,
             "remote_access_profile" => %{"name" => "bootstrap", "version" => 1}
           } = json_response(conn, 200)["data"]

    assert {:ok, %{"profile" => "bootstrap"}} = FrpsToken.verify(remote_access_token)
  end
end
