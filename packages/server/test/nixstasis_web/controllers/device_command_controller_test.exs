defmodule NixstasisWeb.DeviceCommandControllerTest do
  use NixstasisWeb.ConnCase

  alias Nixstasis.Devices
  alias Nixstasis.Domain
  alias Nixstasis.Scripts
  alias NixstasisWeb.RateLimiterStore

  setup do
    {:ok, device} =
      Devices.register_device(%{
        mac_address: "AA:BB:CC:11:22:33",
        product_name: "P1"
      })

    {:ok, approved} = Devices.approve_device(device)
    {:ok, approved, token} = Devices.issue_device_token(approved)

    {:ok, command} =
      Devices.queue_command(approved, %{
        "type" => "install_script",
        "payload_ref" => "install-alpha",
        "payload" => %{
          "content_type" => "text/plain",
          "name" => "alpha",
          "data" => "hello"
        }
      })

    %{device: approved, command: command, token: token}
  end

  test "GET /api/v1/devices/:device_id/command_payloads/:ref returns referenced payload", %{
    conn: conn,
    device: device,
    token: token
  } do
    conn = get(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_payloads/install-alpha")

    assert %{
             "content_type" => "text/plain",
             "name" => "alpha",
             "data" => "hello"
           } = json_response(conn, 200)
  end

  test "POST /api/v1/devices/:device_id/command_results acknowledges results", %{
    conn: conn,
    device: device,
    command: command,
    token: token
  } do
    payload = %{
      "results" => [
        %{
          "command_id" => command.id,
          "status" => "OK",
          "output" => %{"installed" => true}
        }
      ]
    }

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", payload)
    assert %{"data" => %{"acknowledged_count" => 1}} = json_response(conn, 202)
  end

  test "standalone payload references never imply a workbench run on either endpoint", %{
    conn: conn,
    device: device,
    token: token
  } do
    for api <- [:runtime, :json_api], ref <- ["install-disk-v2", "install-disk-v12", Ecto.UUID.generate()] do
      {:ok, command} = Devices.queue_command(device, %{"type" => "install_script", "payload_ref" => ref})
      Devices.pop_pending_commands(device)
      results = %{"results" => [%{"command_id" => command.id, "status" => "OK"}]}
      authenticated = put_device_bearer(conn, token)

      response =
        case api do
          :runtime ->
            post(authenticated, ~p"/api/v1/devices/#{device.id}/command_results", results)

          :json_api ->
            authenticated
            |> put_req_header("accept", "application/vnd.api+json")
            |> put_req_header("content-type", "application/vnd.api+json")
            |> post("/api/json/device_runtime/devices/#{device.id}/command_results", %{"data" => results})
        end

      assert json_response(response, 202)["data"]["acknowledged_count"] == 1
      assert Devices.command_result_status(device.id, command.id) == :ok
    end
  end

  test "NULs in a result cannot stall the batch or poison a policy write", %{
    conn: conn,
    device: device,
    token: token,
    command: first
  } do
    {:ok, assignment} = Nixstasis.CommandAllowlists.queue_revoke_all(device.id)
    {:ok, last} = Devices.queue_command(device, %{"type" => "list_scripts"})
    policy = Enum.find(Devices.pop_pending_commands(device), &(&1.command_payload["type"] == "apply_command_policy"))

    results = [
      %{"command_id" => first.id, "status" => "OK"},
      %{
        "command_id" => policy.id,
        "status" => "FAILED",
        "error" => "failed\0here",
        "output" => [%{"key\0" => ["a\0b", "literal\\u0000", 1, true, nil], "key\\u0000" => "distinct"}]
      },
      %{"command_id" => last.id, "status" => "OK"}
    ]

    for _ <- 1..2 do
      response =
        post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", %{results: results})

      assert json_response(response, 202)["data"]["acknowledged_count"] == 3
    end

    assert {:ok, [delivery]} = Domain.list_command_policy_delivery_results()
    assert delivery.assignment_id == assignment.id
    assert delivery.failure_reason == "failed�here"

    assert delivery.client_payload["output"] == [
             %{"key\\u0000" => ["a�b", "literal\\u0000", 1, true, nil], "key\\\\u0000" => "distinct"}
           ]

    saved = Nixstasis.Repo.get!(Devices.PendingCommand, policy.id)
    assert saved.command_payload["result"] == delivery.client_payload
    assert Devices.command_result_status(device.id, first.id) == :ok
    assert Devices.command_result_status(device.id, last.id) == :ok
  end

  test "a failed write leaves only that command pending and the batch can be replayed", %{
    conn: conn,
    device: device,
    token: token,
    command: first
  } do
    {:ok, middle} = Devices.queue_command(device, %{"type" => "list_scripts"})
    {:ok, last} = Devices.queue_command(device, %{"type" => "list_scripts"})
    assert length(Devices.pop_pending_commands(device)) == 3

    submit = fn ->
      results = for cmd <- [first, middle, last], do: %{"command_id" => cmd.id, "status" => "OK"}
      post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", %{"results" => results})
    end

    Nixstasis.Repo.query!("""
    ALTER TABLE pending_commands ADD CONSTRAINT reject_middle
    CHECK (id <> '#{middle.id}'::uuid OR status <> 'acked')
    """)

    assert json_response(submit.(), 503)["error"]["code"] == "acknowledgement_failed"
    assert Devices.command_result_status(device.id, first.id) == :ok
    assert Devices.command_result_status(device.id, middle.id) == :pending
    assert Devices.command_result_status(device.id, last.id) == :ok

    Nixstasis.Repo.query!("ALTER TABLE pending_commands DROP CONSTRAINT reject_middle")
    assert json_response(submit.(), 202)["data"]["acknowledged_count"] == 3
    assert Devices.command_result_status(device.id, middle.id) == :ok
  end

  test "final write failure rolls back policy changes and retries publish once per command", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, assignment} = Nixstasis.CommandAllowlists.queue_revoke_all(device.id)

    [command] =
      Devices.pop_pending_commands(device) |> Enum.filter(&(&1.command_payload["type"] == "apply_command_policy"))

    Phoenix.PubSub.subscribe(Nixstasis.PubSub, "command_policy_audit")

    submit = fn id ->
      post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", %{
        "results" => [%{"command_id" => id, "status" => "OK"}]
      })
    end

    Nixstasis.Repo.query!("ALTER TABLE pending_commands ADD CONSTRAINT reject_ack CHECK (status <> 'acked') NOT VALID")
    assert json_response(submit.(command.id), 503)["error"]["code"] == "acknowledgement_failed"
    assert {:ok, %{status: :queued}} = Domain.get_command_policy_assignment(assignment.id)
    assert {:ok, []} = Domain.list_command_policy_delivery_results()
    assert Devices.command_result_status(device.id, command.id) == :pending
    refute_received {:command_policy_audit, _}

    Nixstasis.Repo.query!("ALTER TABLE pending_commands DROP CONSTRAINT reject_ack")
    for _ <- 1..2, do: assert(json_response(submit.(command.id), 202)["data"]["acknowledged_count"] == 1)
    assert_receive {:command_policy_audit, %{action: :assignment_acknowledged}}
    refute_received {:command_policy_audit, %{action: :assignment_acknowledged}}
    assert {:ok, [_]} = Domain.list_command_policy_delivery_results()

    {:ok, retried} = Nixstasis.CommandAllowlists.retry_assignment(device.id, assignment.id)
    assert json_response(submit.(retried.id), 202)["data"]["acknowledged_count"] == 1
    assert {:ok, [_, _]} = Domain.list_command_policy_delivery_results()
  end

  test "POST /api/v1/devices/:device_id/command_results completes script test runs", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, draft} =
      Scripts.create_draft(%{"script_permissions" => %{"can_manage" => true}}, %{
        name: "result-script",
        front_matter: %{"name" => "result-script", "schema" => %{"type" => "object"}},
        body: "def main():\n    return {}\n"
      })

    {:ok, version} =
      Domain.create_script_version(%{
        script_draft_id: draft.id,
        version: "1",
        status: :validated,
        front_matter: draft.front_matter,
        body: draft.body,
        rendered_content: Scripts.render_draft(draft)
      })

    {:ok, run} =
      Scripts.queue_test_run(%{"script_permissions" => %{"can_manage" => true}}, draft, version, [device])

    %{id: command_id} =
      device
      |> Devices.pop_pending_commands()
      |> Enum.find(&(&1.command_payload["type"] == "run_script"))

    payload = %{
      "results" => [
        %{
          "command_id" => command_id,
          "status" => "OK",
          "output" => %{"status" => "passed", "validation" => "valid"}
        }
      ]
    }

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", payload)
    assert %{"data" => %{"acknowledged_count" => 1}} = json_response(conn, 202)

    completed = Domain.list_script_test_runs() |> elem(1) |> Enum.find(&(&1.id == run.id))
    assert completed.status == :passed
    assert completed.completed_at
  end

  test "POST /api/v1/devices/:device_id/command_results records acknowledged command policy delivery", %{
    conn: conn,
    device: device,
    token: token
  } do
    Phoenix.PubSub.subscribe(Nixstasis.PubSub, "command_policy_audit")

    {:ok, assignment} =
      Domain.create_command_policy_assignment(%{
        device_id: device.id,
        revision: 1,
        version: "policy-1",
        resolved_policy: %{"commands" => %{"df" => "/usr/bin/df"}}
      })

    {:ok, command} = Nixstasis.CommandAllowlists.retry_assignment(assignment.device_id, assignment.id)

    payload = %{
      "results" => [
        %{"command_id" => command.id, "status" => "OK", "output" => %{"commands_applied" => 1}}
      ]
    }

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", payload)
    assert %{"data" => %{"acknowledged_count" => 1}} = json_response(conn, 202)

    assignment = Domain.get_command_policy_assignment(assignment.id) |> elem(1)
    assert assignment.status == :acknowledged
    assert assignment.acknowledged_at

    [result] =
      Domain.list_command_policy_delivery_results() |> elem(1) |> Enum.filter(&(&1.assignment_id == assignment.id))

    assert result.status == :acknowledged
    assert_receive {:command_policy_audit, %{action: :assignment_acknowledged, assignment_id: assignment_id}}
    assert assignment_id == assignment.id
  end

  test "POST /api/v1/devices/:device_id/command_results records stale command policy delivery", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, assignment} =
      Domain.create_command_policy_assignment(%{
        device_id: device.id,
        revision: 3,
        version: "policy-3",
        resolved_policy: %{"commands" => %{"df" => "/usr/bin/df"}}
      })

    {:ok, command} = Nixstasis.CommandAllowlists.retry_assignment(assignment.device_id, assignment.id)

    payload = %{
      "results" => [
        %{
          "command_id" => command.id,
          "status" => "FAILED",
          "error" => "policy revision 2 is older than current revision 3"
        }
      ]
    }

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", payload)
    assert %{"data" => %{"acknowledged_count" => 1}} = json_response(conn, 202)

    [result] =
      Domain.list_command_policy_delivery_results() |> elem(1) |> Enum.filter(&(&1.assignment_id == assignment.id))

    assert result.status == :stale
  end

  test "POST /api/v1/devices/:device_id/command_results records unsupported command policy delivery", %{
    conn: conn,
    device: device,
    token: token
  } do
    {:ok, assignment} =
      Domain.create_command_policy_assignment(%{
        device_id: device.id,
        revision: 2,
        version: "policy-2",
        resolved_policy: %{"commands" => %{"df" => "/usr/bin/df"}}
      })

    {:ok, command} = Nixstasis.CommandAllowlists.retry_assignment(assignment.device_id, assignment.id)

    payload = %{
      "results" => [
        %{"command_id" => command.id, "status" => "FAILED", "error" => "unsupported command: apply_command_policy"}
      ]
    }

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", payload)
    assert %{"data" => %{"acknowledged_count" => 1}} = json_response(conn, 202)

    assignment = Domain.get_command_policy_assignment(assignment.id) |> elem(1)
    assert assignment.status == :failed
    assert assignment.failed_at

    [result] =
      Domain.list_command_policy_delivery_results() |> elem(1) |> Enum.filter(&(&1.assignment_id == assignment.id))

    assert result.status == :unsupported
    assert result.failure_reason == "unsupported command: apply_command_policy"
  end

  test "POST /api/v1/devices/:device_id/command_results rejects missing token", %{conn: conn, device: device} do
    conn = post(conn, ~p"/api/v1/devices/#{device.id}/command_results", %{"results" => []})

    assert %{"error" => %{"code" => "missing_api_key"}} = json_response(conn, 401)
  end

  test "POST /api/v1/devices/:device_id/command_results rejects invalid token", %{conn: conn, device: device} do
    conn = post(put_device_bearer(conn, "wrong"), ~p"/api/v1/devices/#{device.id}/command_results", %{"results" => []})

    assert %{"error" => %{"code" => "invalid_api_key"}} = json_response(conn, 401)
  end

  test "POST /api/v1/devices/:device_id/command_results rejects wrong-device token", %{conn: conn, device: device} do
    {:ok, other} = Devices.register_device(%{mac_address: "AA:BB:CC:11:22:44", product_name: "P2"})
    {:ok, other} = Devices.approve_device(other)
    {:ok, _other, other_token} = Devices.issue_device_token(other)

    conn =
      post(
        put_device_bearer(conn, other_token),
        ~p"/api/v1/devices/#{device.id}/command_results",
        %{"results" => []}
      )

    assert %{"error" => %{"code" => "invalid_api_key"}} = json_response(conn, 401)
  end

  test "GET /api/v1/devices/:device_id/command_payloads/:ref rejects missing token", %{conn: conn, device: device} do
    conn = get(conn, ~p"/api/v1/devices/#{device.id}/command_payloads/install-alpha")

    assert %{"error" => %{"code" => "missing_api_key"}} = json_response(conn, 401)
  end

  test "GET /api/v1/devices/:device_id/command_payloads/:ref rejects invalid token", %{conn: conn, device: device} do
    conn = get(put_device_bearer(conn, "wrong"), ~p"/api/v1/devices/#{device.id}/command_payloads/install-alpha")

    assert %{"error" => %{"code" => "invalid_api_key"}} = json_response(conn, 401)
  end

  test "GET /api/v1/devices/:device_id/command_payloads/:ref rejects wrong-device token", %{
    conn: conn,
    device: device
  } do
    {:ok, other} = Devices.register_device(%{mac_address: "AA:BB:CC:11:22:55", product_name: "P2"})
    {:ok, other} = Devices.approve_device(other)
    {:ok, _other, other_token} = Devices.issue_device_token(other)

    conn = get(put_device_bearer(conn, other_token), ~p"/api/v1/devices/#{device.id}/command_payloads/install-alpha")

    assert %{"error" => %{"code" => "invalid_api_key"}} = json_response(conn, 401)
  end

  test "POST /api/v1/devices/:device_id/heartbeat rejects missing token", %{conn: conn, device: device} do
    conn = post(conn, ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{"error" => %{"code" => "missing_api_key"}} = json_response(conn, 401)
  end

  test "POST /api/v1/devices/:device_id/heartbeat rejects invalid token", %{conn: conn, device: device} do
    conn = post(put_device_bearer(conn, "wrong"), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{"error" => %{"code" => "invalid_api_key"}} = json_response(conn, 401)
  end

  test "POST /api/v1/devices/:device_id/heartbeat rejects wrong-device token", %{conn: conn, device: device} do
    {:ok, other} = Devices.register_device(%{mac_address: "AA:BB:CC:11:22:66", product_name: "P2"})
    {:ok, other} = Devices.approve_device(other)
    {:ok, _other, other_token} = Devices.issue_device_token(other)

    conn = post(put_device_bearer(conn, other_token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{"error" => %{"code" => "invalid_api_key"}} = json_response(conn, 401)
  end

  test "POST /api/v1/devices/:device_id/heartbeat returns 429 over authenticated device rate limit", %{
    conn: conn,
    device: device,
    token: token
  } do
    configure_rate_limit(heartbeat_limit: 1)

    assert post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})
           |> json_response(200)

    conn = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})

    assert %{"error" => %{"code" => "rate_limited"}} = json_response(conn, 429)
  end

  test "invalid-token traffic cannot consume an authenticated device heartbeat quota", %{
    conn: conn,
    device: device,
    token: token
  } do
    configure_rate_limit(heartbeat_limit: 1)

    for _ <- 1..5 do
      invalid = post(put_device_bearer(conn, "wrong"), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})
      assert %{"error" => %{"code" => "invalid_api_key"}} = json_response(invalid, 401)
    end

    assert post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})
           |> json_response(200)

    limited = post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})
    assert %{"error" => %{"code" => "rate_limited"}} = json_response(limited, 429)
  end

  test "authenticated heartbeat and command-result quotas are independent", %{
    conn: conn,
    device: device,
    token: token
  } do
    configure_rate_limit(heartbeat_limit: 1, device_limit: 1)

    assert post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})
           |> json_response(200)

    assert post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", %{"results" => []})
           |> json_response(202)

    assert post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/heartbeat", %{})
           |> json_response(429)

    assert post(put_device_bearer(conn, token), ~p"/api/v1/devices/#{device.id}/command_results", %{"results" => []})
           |> json_response(429)
  end

  test "approved device without token hash cannot use runtime endpoints", %{conn: conn} do
    {:ok, device} = Devices.register_device(%{mac_address: "AA:BB:CC:11:22:77", product_name: "P3"})
    {:ok, approved} = Devices.approve_device(device)
    assert is_nil(approved.api_token_hash)

    heartbeat = post(put_device_bearer(conn, "anything"), ~p"/api/v1/devices/#{approved.id}/heartbeat", %{})
    assert %{"error" => %{"code" => "missing_api_key"}} = json_response(heartbeat, 401)

    results =
      post(
        put_device_bearer(conn, "anything"),
        ~p"/api/v1/devices/#{approved.id}/command_results",
        %{"results" => []}
      )

    assert %{"error" => %{"code" => "missing_api_key"}} = json_response(results, 401)

    payload = get(put_device_bearer(conn, "anything"), ~p"/api/v1/devices/#{approved.id}/command_payloads/ref")
    assert %{"error" => %{"code" => "missing_api_key"}} = json_response(payload, 401)
  end

  defp configure_rate_limit(overrides) do
    previous = Application.get_env(:nixstasis, :rate_limit)

    values =
      [preauth_limit: 100, preauth_global_limit: 1_000, preauth_max_keys: 128, window_ms: 60_000]
      |> Keyword.merge(overrides)

    Application.put_env(:nixstasis, :rate_limit, values)
    RateLimiterStore.clear()

    on_exit(fn ->
      RateLimiterStore.clear()

      if previous do
        Application.put_env(:nixstasis, :rate_limit, previous)
      else
        Application.delete_env(:nixstasis, :rate_limit)
      end
    end)
  end
end
