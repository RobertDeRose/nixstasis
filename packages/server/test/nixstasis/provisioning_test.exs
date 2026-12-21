defmodule Nixstasis.ProvisioningTest do
  use Nixstasis.DataCase

  alias Nixstasis.Devices
  alias Nixstasis.Provisioning

  setup do
    :ok = Provisioning.reset()

    on_exit(fn ->
      :ok = Provisioning.reset()
    end)

    :ok
  end

  test "the worker starts while lease recovery waits for the database" do
    # Hold the shared sandbox connection until the worker acknowledges startup.
    {:ok, pid} = Repo.checkout(fn -> GenServer.start_link(Provisioning, [], timeout: 1_000) end)
    :ok = GenServer.stop(pid)
  end

  test "generated provisioning URL matches the UUID-bound bootstrap proxy" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:09"})
    host = Nixstasis.Devices.FrpsToken.device_name(device.id) <> "-provisioning"

    assert URI.parse(Provisioning.route_url(device)).host ==
             host <> "." <> Application.get_env(:nixstasis, :base_domain)
  end

  test "delivers a raw config through the bootstrap route and withdraws access" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:01"})
    parent = self()

    submit_fun = fn url, body, filename ->
      send(parent, {:submitted, url, body, filename})
      {:ok, %{job_id: "job-1", job_url: "/api/jobs/job-1", state: "submitted"}}
    end

    get_job_fun = fn url, _opts ->
      assert String.ends_with?(url, "/api/jobs/job-1")

      {:ok,
       %{
         "id" => "job-1",
         "state" => "succeeded",
         "current_step" => "complete",
         "events" => [%{"step" => "activate", "status" => "ok"}],
         "result" => %{"reapply" => false, "warnings" => []}
       }}
    end

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "config = true\n",
               filename: "config.toml",
               readiness_fun: readiness_success_fun(),
               submit_fun: submit_fun,
               get_job_fun: get_job_fun,
               sleep_fun: fn _milliseconds -> :ok end
             )

    assert delivery.state == :succeeded
    assert delivery.job_id == "job-1"
    assert delivery.artifact_filename == "config.toml"
    assert delivery.artifact_size == 14
    assert delivery.result == %{"reapply" => false, "warnings" => []}
    assert_received {:submitted, url, "config = true\n", "config.toml"}
    assert url =~ "/api/config"

    refreshed_device = Devices.get_device!(device.id)
    assert refreshed_device.remote_access_profile == "default"
    refute refreshed_device.remote_access_requested
  end

  test "waits for the route before posting the bootstrap artifact" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:30"})
    parent = self()
    attempts = start_supervised!({Agent, fn -> 0 end})

    assert {:ok, %{state: :succeeded}} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_timeout_ms: 1_000,
               readiness_interval_ms: 0,
               readiness_backoff_ms: 0,
               readiness_fun: fn url, request_opts ->
                 send(parent, {:readiness_probe, url, request_opts})

                 attempt = Agent.get_and_update(attempts, &{&1, &1 + 1})

                 case attempt do
                   0 -> {:ok, 404}
                   1 -> {:error, :econnrefused}
                   _ -> {:ok, 405}
                 end
               end,
               submit_fun: fn _url, _body, _filename ->
                 send(parent, :artifact_submitted)
                 {:ok, %{job_id: "job-ready", job_url: "/api/jobs/job-ready", state: "submitted"}}
               end,
               get_job_fun: fn _url, _opts ->
                 {:ok, %{"id" => "job-ready", "state" => "succeeded", "result" => %{}}}
               end,
               sleep_fun: fn _milliseconds -> :ok end
             )

    assert_receive {:readiness_probe, _url, _opts}
    assert_receive {:readiness_probe, _url, _opts}
    assert_receive {:readiness_probe, _url, _opts}
    assert_received :artifact_submitted
  end

  test "only readiness responses strictly before the deadline can trigger an upload" do
    clock = start_supervised!({Agent, fn -> 0 end})
    parent = self()

    for {elapsed, status} <- [{9, 200}, {10, 200}, {11, 405}] do
      device = device_fixture(%{mac_address: "AA:BB:CC:DD:CF:#{elapsed + 10}"})
      Agent.update(clock, fn _ -> 0 end)

      assert {:ok, delivery} =
               Provisioning.deliver(operator_session(device), device.id, "bundle",
                 readiness_timeout_ms: 10,
                 readiness_clock_fun: fn -> Agent.get(clock, & &1) end,
                 readiness_fun: fn _, _ ->
                   Agent.update(clock, fn _ -> elapsed end)
                   {:ok, status}
                 end,
                 submit_fun: fn _, _, _ ->
                   send(parent, :uploaded)
                   {:error, {:http, 400, "stop after submission"}}
                 end
               )

      if elapsed < 10 do
        assert_received :uploaded
      else
        refute_received :uploaded
        assert delivery.state == :failed
        assert delivery.error =~ "route readiness"
        assert delivery.error =~ "timeout"
        assert delivery.lease_withdrawn_at
        refute Devices.get_device!(device.id).remote_access_requested
      end
    end
  end

  test "fails and withdraws access when the route never becomes ready" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:31"})
    readiness_state = start_supervised!({Agent, fn -> %{clock: 0, max_request_timeout: 0} end})

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_timeout_ms: 5,
               readiness_interval_ms: 0,
               readiness_backoff_ms: 0,
               readiness_clock_fun: fn ->
                 Agent.get_and_update(readiness_state, fn state ->
                   {state.clock, %{state | clock: state.clock + 1}}
                 end)
               end,
               readiness_fun: fn _url, request_opts ->
                 request_timeout = Keyword.fetch!(request_opts, :request_timeout_ms)

                 Agent.update(readiness_state, fn state ->
                   %{state | max_request_timeout: max(state.max_request_timeout, request_timeout)}
                 end)

                 {:error, :econnrefused}
               end,
               submit_fun: fn _url, _body, _filename -> flunk("must not post before route readiness") end,
               sleep_fun: fn _milliseconds -> :ok end
             )

    assert delivery.state == :failed
    assert delivery.error =~ "route readiness"
    assert delivery.error =~ "timeout"
    assert delivery.lease_withdrawn_at
    refute Devices.get_device!(device.id).remote_access_requested
    readiness_state = Agent.get(readiness_state, & &1)
    assert readiness_state.clock > 0
    assert readiness_state.max_request_timeout <= 5
  end

  test "keeps the lease when an accepted response exceeds the receive budget" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:32"})
    Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _url, _body, _filename ->
                 {:error, {:response_too_large, 202, 1_048_576}}
               end
             )

    assert delivery.state == :indeterminate
    assert delivery.error =~ "HTTP 202"
    assert delivery.error =~ "receive limit"
    assert is_nil(delivery.lease_withdrawn_at)
    assert Devices.get_device!(device.id).remote_access_requested
    assert_receive {:provisioning_audit, %{action: :bootstrap_indeterminate, delivery_id: delivery_id}}
    assert delivery_id == delivery.id
  end

  test "fails and withdraws the lease for an oversized definitive client-error response" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:33"})

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _url, _body, _filename ->
                 {:error, {:response_too_large, 400, 1_048_576}}
               end
             )

    assert delivery.state == :failed
    assert delivery.error =~ "HTTP 400"
    assert delivery.error =~ "receive limit"
    assert delivery.lease_withdrawn_at
    refute Devices.get_device!(device.id).remote_access_requested
  end

  test "caps a poll request and sleep at the remaining deadline" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:38"})
    parent = self()
    clock = :atomics.new(1, [])

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               readiness_fun: readiness_success_fun(),
               poll_timeout_ms: 200,
               poll_interval_ms: 300,
               poll_clock_fun: fn -> :atomics.get(clock, 1) end,
               sleep_fun: fn ms -> :atomics.add(clock, 1, ms) end,
               submit_fun: fn _, _, _ -> {:ok, %{job_id: "job-1", job_url: "/api/jobs/job-1", state: "submitted"}} end,
               get_job_fun: fn _, opts ->
                 send(parent, {:poll, opts[:request_timeout_ms]})
                 {:ok, %{"id" => "job-1", "state" => "running"}}
               end
             )

    assert delivery.state == :indeterminate
    assert :atomics.get(clock, 1) == 200
    assert_received {:poll, 200}
    refute_received {:poll, _}
  end

  test "rejects a successful response that arrives after the deadline" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:39"})
    clock = :atomics.new(1, [])

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               readiness_fun: readiness_success_fun(),
               poll_timeout_ms: 200,
               poll_clock_fun: fn -> :atomics.get(clock, 1) end,
               submit_fun: fn _, _, _ -> {:ok, %{job_id: "job-1", job_url: "/api/jobs/job-1", state: "submitted"}} end,
               get_job_fun: fn _, _ ->
                 :atomics.add(clock, 1, 201)
                 {:ok, %{"id" => "job-1", "state" => "succeeded", "result" => %{"reapply" => false}}}
               end
             )

    assert delivery.state == :indeterminate
    assert is_nil(delivery.lease_withdrawn_at)
  end

  test "fails an oversized polling 404 instead of treating it as unknown" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:34"})

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _url, _body, _filename ->
                 {:ok, %{job_id: "job-gone", job_url: "/api/jobs/job-gone", state: "submitted"}}
               end,
               get_job_fun: fn _url, _opts -> {:error, {:response_too_large, 404, 1_048_576}} end,
               sleep_fun: fn _milliseconds -> flunk("must not retry a missing job") end
             )

    assert delivery.state == :failed
    assert delivery.error =~ "provisioning job was not found"
    assert delivery.error =~ "receive limit"
    assert delivery.lease_withdrawn_at
  end

  test "keeps the lease when a success submission omits its job URL" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:08"})
    Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _url, _body, _filename ->
                 {:ok, %{job_id: "job-no-url", state: "succeeded"}}
               end,
               get_job_fun: fn _url, _opts -> flunk("must not poll without a job URL") end
             )

    assert delivery.state == :indeterminate
    assert delivery.error =~ "invalid accepted response"
    assert is_nil(delivery.lease_withdrawn_at)
    assert Devices.get_device!(device.id).remote_access_requested
    assert_receive {:provisioning_audit, %{action: :bootstrap_indeterminate, delivery_id: delivery_id}}
    assert delivery_id == delivery.id
  end

  test "keeps the lease when a job response omits its id" do
    assert_invalid_job_id(%{})
  end

  test "keeps the lease when a job response id does not match the submitted job" do
    assert_invalid_job_id(%{"id" => "job-other"})
  end

  defp assert_invalid_job_id(fields) do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:09"})
    Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")
    clock = :atomics.new(1, [])
    response = Map.merge(%{"state" => "succeeded", "result" => %{"reapply" => false}}, fields)

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               poll_timeout_ms: 100,
               poll_interval_ms: 100,
               poll_clock_fun: fn -> :atomics.get(clock, 1) end,
               sleep_fun: fn ms -> :atomics.add(clock, 1, ms) end,
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _url, _body, _filename ->
                 {:ok, %{job_id: "job-expected", job_url: "/api/jobs/job-expected", state: "submitted"}}
               end,
               get_job_fun: fn _url, _opts -> {:ok, response} end
             )

    assert delivery.state == :indeterminate
    assert delivery.error =~ "job polling outcome is unknown"
    assert delivery.error =~ "invalid_job_payload"
    assert is_nil(delivery.lease_withdrawn_at)
    assert Devices.get_device!(device.id).remote_access_requested
    assert_receive {:provisioning_audit, %{action: :bootstrap_indeterminate, delivery_id: delivery_id}}
    assert delivery_id == delivery.id
  end

  test "keeps the lease for every invalid initial bootstrap reapply value" do
    Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")

    for {invalid_reapply, index} <- Enum.with_index([true, "false", nil, 1]) do
      device =
        device_fixture(%{
          mac_address: "AA:BB:CC:DD:EE:" <> String.pad_leading(to_string(index + 11), 2, "0")
        })

      job_id = "job-reapply-#{index}"

      assert {:ok, delivery} =
               Provisioning.deliver(operator_session(device), device.id, "bundle",
                 filename: "config-bundle.tar.gz",
                 readiness_fun: readiness_success_fun(),
                 submit_fun: fn _url, _body, _filename ->
                   {:ok, %{job_id: job_id, job_url: "/api/jobs/#{job_id}", state: "submitted"}}
                 end,
                 get_job_fun: fn _url, _opts ->
                   {:ok,
                    %{
                      "id" => job_id,
                      "state" => "succeeded",
                      "result" => %{"reapply" => invalid_reapply}
                    }}
                 end,
                 sleep_fun: fn _milliseconds -> :ok end
               )

      assert delivery.state == :indeterminate
      assert delivery.error =~ "invalid result.reapply"
      assert is_nil(delivery.lease_withdrawn_at)
      assert Devices.get_device!(device.id).remote_access_requested
      assert_receive {:provisioning_audit, %{action: :bootstrap_indeterminate, delivery_id: delivery_id}}
      assert delivery_id == delivery.id
    end
  end

  test "returns a terminal success idempotently without reposting" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:07"})

    submit_fun = fn _url, _body, _filename ->
      {:ok, %{job_id: "job-idempotent", job_url: "/api/jobs/job-idempotent", state: "submitted"}}
    end

    get_job_fun = fn _url, _opts ->
      {:ok, %{"id" => "job-idempotent", "state" => "succeeded", "result" => %{"reapply" => false}}}
    end

    assert {:ok, %{state: :succeeded} = delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: submit_fun,
               get_job_fun: get_job_fun,
               sleep_fun: fn _milliseconds -> :ok end
             )

    assert {:ok, replayed} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               submit_fun: fn _url, _body, _filename -> flunk("must not repost a terminal success") end
             )

    assert replayed.id == delivery.id
    assert replayed.state == :succeeded
  end

  test "retries only a queue-full response before submitting once" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:02"})
    counter = start_supervised!({Agent, fn -> 0 end})

    submit_fun = fn _url, _body, _filename ->
      attempt = Agent.get_and_update(counter, fn count -> {count + 1, count + 1} end)

      if attempt == 1 do
        {:error, {:http, 409, "the provision queue is full"}}
      else
        {:ok, %{job_id: "job-2", job_url: "/api/jobs/job-2", state: "running"}}
      end
    end

    get_job_fun = fn url, _opts ->
      assert String.ends_with?(url, "/api/jobs/job-2")
      {:ok, %{"id" => "job-2", "state" => "succeeded", "result" => %{"reapply" => false}}}
    end

    assert {:ok, %{state: :succeeded}} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: submit_fun,
               get_job_fun: get_job_fun,
               sleep_fun: fn _milliseconds -> :ok end
             )

    assert Agent.get(counter, & &1) == 2
  end

  test "a conflict retry cannot upload after the original lease expires" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:02"})
    parent = self()

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _, _, _ ->
                 send(parent, :uploaded)
                 {:error, {:http, 409, "queue full"}}
               end,
               sleep_fun: fn _ -> expire_lease(device) end
             )

    assert_received :uploaded
    refute_received :uploaded
    assert delivery.state == :failed
    assert delivery.error =~ "lease expired before upload"
    assert delivery.lease_withdrawn_at
  end

  test "a terminal upload response still triggers a poll at the supplied job URL" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:02"})
    parent = self()

    assert {:ok, %{state: :succeeded}} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _, _, _ ->
                 {:ok, %{job_id: "done", job_url: "/api/jobs/done", state: "succeeded"}}
               end,
               get_job_fun: fn url, _ ->
                 send(parent, {:polled, url})
                 {:ok, %{"id" => "done", "state" => "succeeded", "result" => %{}}}
               end
             )

    assert_received {:polled, url}
    assert url == Provisioning.route_url(device) <> "/api/jobs/done"
  end

  test "keeps access and records an indeterminate delivery after an ambiguous upload" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:03"})

    assert {:ok, %{state: :indeterminate} = delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _url, _body, _filename -> {:error, {:transport, :timeout}} end,
               sleep_fun: fn _milliseconds -> :ok end
             )

    assert Devices.get_device!(device.id).remote_access_requested

    assert {:error, {:reconciliation_required, reconciliation}} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               submit_fun: fn _url, _body, _filename -> flunk("must not resubmit") end
             )

    assert reconciliation.id == delivery.id
    assert reconciliation.state == :indeterminate

    :ok = Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")
    assert :ok = Provisioning.withdraw_delivery(operator_session(device), delivery.id)
    assert_receive {:provisioning_audit, %{action: :bootstrap_lease_withdrawn}}
    assert :ok = Provisioning.withdraw_delivery(operator_session(device), delivery.id)
    refute_received {:provisioning_audit, _}
    refute Devices.get_device!(device.id).remote_access_requested
  end

  test "withdrawal of a retained lease does not wait behind another delivery" do
    first = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:46"})
    second = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:47"})

    {:ok, retained} =
      Provisioning.deliver(operator_session(first), first.id, "bundle",
        readiness_fun: readiness_success_fun(),
        submit_fun: fn _, _, _ -> {:error, {:transport, :timeout}} end
      )

    parent = self()

    task =
      Task.async(fn ->
        Provisioning.deliver(operator_session(second), second.id, "bundle",
          readiness_fun: readiness_success_fun(),
          submit_fun: fn _, _, _ -> {:ok, %{job_id: "job-1", job_url: "/api/jobs/job-1", state: "submitted"}} end,
          get_job_fun: fn _, _ ->
            send(parent, {:polling, self()})

            receive do
              :finish_poll -> {:ok, %{"id" => "job-1", "state" => "failed"}}
            after
              2000 -> {:error, {:http, 404, "gone"}}
            end
          end
        )
      end)

    assert_receive {:polling, worker}, 2000
    assert :ok = Provisioning.withdraw_delivery(operator_session(first), retained.id)
    refute Devices.get_device!(first.id).remote_access_requested
    assert Devices.get_device!(second.id).remote_access_requested
    send(worker, :finish_poll)
    assert {:ok, _} = Task.await(task)
  end

  test "retrying an interrupted withdrawal restores the other operator's lease" do
    device = device_fixture(%{})
    {:ok, original, other} = Devices.open_remote_access_lease(device, profile: "default", audit_owner: "other")
    {delivery, lease} = interrupted_withdrawal(device)
    session = operator_session(device)
    :ok = Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")

    assert :ok = Provisioning.withdraw_delivery(session, delivery.id)
    assert Devices.RemoteAccess.get(lease.id).revoked_at
    assert Devices.remote_access_lease_active?(other)
    restored = Devices.get_device!(device.id)
    assert restored.remote_access_profile == original.remote_access_profile
    assert restored.remote_access_owner == "other"
    assert {:ok, recorded} = Provisioning.get_delivery(session, delivery.id)
    assert recorded.lease_withdrawn_at == delivery.lease_withdrawn_at
    refute_received {:provisioning_audit, _}
  end

  test "provisioning restart finishes an interrupted withdrawal without waiting for the lease timer" do
    device = device_fixture(%{})
    {delivery, lease} = interrupted_withdrawal(device)
    :ok = Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")

    restart_worker(Provisioning)

    assert Devices.RemoteAccess.get(lease.id).revoked_at
    refute Devices.get_device!(device.id).remote_access_requested
    assert {:ok, recorded} = Provisioning.get_delivery(operator_session(device), delivery.id)
    assert recorded.lease_withdrawn_at == delivery.lease_withdrawn_at
    refute_received {:provisioning_audit, _}
  end

  test "withdrawal after restart closes the original delivery lease" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:40"})

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _, _, _ -> {:error, {:transport, :timeout}} end
             )

    restart_worker(Devices.RemoteAccessLeases)
    restart_worker(Provisioning)
    assert Devices.remote_access_active?(Devices.get_device!(device.id))
    assert :ok = Provisioning.withdraw_delivery(operator_session(device), delivery.id)
    refute Devices.remote_access_active?(Devices.get_device!(device.id))
  end

  test "withdrawal after restart preserves another operator's lease and profile" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:41"})

    {:ok, original, operator_lease} =
      Devices.open_remote_access_lease(device, profile: "default", audit_owner: "another-operator", ttl_ms: 120_000)

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _, _, _ -> {:error, {:transport, :timeout}} end,
               lease_ttl_ms: 60_000
             )

    restart_worker(Devices.RemoteAccessLeases)
    restart_worker(Provisioning)
    assert :ok = Provisioning.withdraw_delivery(operator_session(device), delivery.id)
    remaining = Devices.get_device!(device.id)
    assert Devices.remote_access_lease_active?(operator_lease)
    assert remaining.remote_access_profile == "default"
    assert remaining.remote_access_expires_at == original.remote_access_expires_at
    assert remaining.remote_access_owner == "another-operator"
  end

  test "a new browser lease cannot interrupt an active bootstrap delivery" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:42"})

    {:ok, delivery} =
      Provisioning.deliver(operator_session(device), device.id, "bundle",
        readiness_fun: readiness_success_fun(),
        submit_fun: fn _, _, _ -> {:error, {:transport, :timeout}} end
      )

    bootstrap = Nixstasis.Devices.RemoteAccess.for_owner("provisioning", delivery.id)
    {:ok, selected, browser_id} = Devices.open_remote_access_lease(Devices.get_device!(device.id), profile: "default")
    assert selected.remote_access_profile == "device-bootstrap"
    assert Nixstasis.Devices.RemoteAccess.selected(device.id).id == bootstrap.id
    assert Devices.remote_access_lease_active?(browser_id)
    Provisioning.withdraw_delivery(operator_session(device), delivery.id)
    assert Devices.get_device!(device.id).remote_access_profile == "default"
  end

  test "resume after restart keeps the original lease and closes only that lease on completion" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:43"})
    {:ok, original, operator_id} = Devices.open_remote_access_lease(device, profile: "default", ttl_ms: 120_000)
    {delivery, lease} = running_delivery(device)
    restart_worker(Devices.RemoteAccessLeases)
    restart_worker(Provisioning)

    assert {:ok, finished} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               submit_fun: fn _, _, _ -> flunk("resume must not upload again") end,
               get_job_fun: fn _, _ ->
                 current = Nixstasis.Devices.RemoteAccess.for_owner("provisioning", delivery.id)
                 assert current.id == lease.id
                 assert current.expires_at == lease.expires_at
                 {:ok, %{"id" => "job-resume", "state" => "succeeded", "result" => %{}}}
               end
             )

    assert finished.id == delivery.id
    assert finished.lease_withdrawn_at
    refute Devices.remote_access_lease_active?(lease.id)
    assert Devices.remote_access_lease_active?(operator_id)
    assert Repo.aggregate(Nixstasis.Devices.RemoteAccessLease, :count) == 2
    assert Devices.get_device!(device.id).remote_access_expires_at == original.remote_access_expires_at
  end

  test "a failed poll never exposes an incomplete terminal delivery to recovery" do
    device = device_fixture(%{})
    session = operator_session(device)
    {delivery, lease} = running_delivery(device)
    id = delivery.id
    :ok = Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")

    # Reject the intermediate state that would let recovery mistake a failed poll for an expired lease.
    Repo.query!("""
    ALTER TABLE provisioning_deliveries ADD CONSTRAINT complete_job_failure
    CHECK (state <> 'failed' OR (completed_at IS NOT NULL AND lease_withdrawn_at IS NOT NULL)) NOT VALID
    """)

    job = %{"id" => delivery.job_id, "state" => "failed", "error" => "apply failed", "rollback_status" => "complete"}

    assert {:ok, failed} =
             Provisioning.deliver(session, device.id, "bundle",
               attempt_id: delivery.attempt_id,
               get_job_fun: fn _, _ -> {:ok, job} end
             )

    assert failed.state == :failed
    assert failed.job_payload == job
    assert failed.rollback_status == "complete"
    assert failed.error == "apply failed"
    assert failed.completed_at
    assert failed.lease_withdrawn_at
    assert Devices.RemoteAccess.get(lease.id).revoked_at
    assert_receive {:provisioning_audit, %{action: :bootstrap_failed, delivery_id: ^id}}

    restart_worker(Devices.RemoteAccessLeases)
    assert {:ok, replay} = Provisioning.deliver(session, device.id, "bundle", attempt_id: delivery.attempt_id)
    assert replay.completed_at == failed.completed_at
    assert replay.lease_withdrawn_at == failed.lease_withdrawn_at
    refute_received {:provisioning_audit, %{delivery_id: ^id}}
  end

  test "only provisioning startup retires an attempt interrupted before lease creation" do
    device = device_fixture(%{})
    session = operator_session(device)
    delivery = submitting_delivery(device)
    id = delivery.id

    # A manager restart alone can coincide with a worker that is still opening the lease.
    restart_worker(Devices.RemoteAccessLeases)
    assert {:error, {:existing_delivery, %{id: ^id}}} = Provisioning.withdraw_delivery(session, id)
    :ok = Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")
    restart_worker(Provisioning)

    assert {:ok, recovered} = Provisioning.deliver(session, device.id, "bundle", attempt_id: delivery.attempt_id)
    assert recovered.state == :indeterminate
    assert recovered.lease_withdrawn_at
    assert is_nil(Devices.RemoteAccess.for_owner("provisioning", id))
    assert_receive {:provisioning_audit, %{action: :bootstrap_indeterminate, delivery_id: ^id}}
    assert :ok = Provisioning.withdraw_delivery(session, id)
    restart_worker(Provisioning)
    refute_received {:provisioning_audit, %{delivery_id: ^id}}

    assert {:error, {:reconciliation_required, %{id: ^id}}} = Provisioning.deliver(session, device.id, "bundle")

    assert {:ok, replacement} =
             Provisioning.deliver(session, device.id, "bundle",
               attempt_id: Ecto.UUID.generate(),
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _, _, _ -> {:error, {:http, 400, "rejected"}} end
             )

    refute replacement.id == id
    assert replacement.state == :failed
  end

  test "recovery records an expiry during manager downtime before any resume or withdrawal" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:44"})
    {delivery, lease} = running_delivery(device)
    session = operator_session(device)
    :ok = Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")

    expire_during_restart(lease)
    assert {:ok, recovered} = Provisioning.get_delivery(session, delivery.id)
    assert recovered.state == :indeterminate
    assert recovered.lease_withdrawn_at
    assert Nixstasis.Devices.RemoteAccess.get(lease.id).revoked_at
    id = delivery.id
    assert_receive {:provisioning_audit, %{action: :bootstrap_lease_expired, delivery_id: ^id}}
    assert :ok = Provisioning.withdraw_delivery(session, delivery.id)

    restart_worker(Devices.RemoteAccessLeases)
    restart_worker(Provisioning)
    send(Provisioning, {:remote_access_lease_expired, lease.id})

    assert {:error, {:reconciliation_required, updated}} =
             Provisioning.deliver(session, device.id, "bundle",
               submit_fun: fn _, _, _ -> flunk("must not upload") end,
               get_job_fun: fn _, _ -> flunk("must not poll without the original authorization") end
             )

    assert updated.id == delivery.id
    assert updated.lease_withdrawn_at == recovered.lease_withdrawn_at
    refute_received {:provisioning_audit, %{action: :bootstrap_lease_expired, delivery_id: ^id}}
    assert Repo.aggregate(Nixstasis.Devices.RemoteAccessLease, :count) == 1
    refute Devices.remote_access_active?(Devices.get_device!(device.id))
  end

  test "recovery finishes a missed withdrawal even before the provisioning worker starts" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:46"})
    {delivery, lease} = running_delivery(device)

    restart_worker(Provisioning, fn ->
      # Simulate interruption between revoking the lease and recording the expiry.
      assert :ok = Devices.close_remote_access_lease(lease.id)
      restart_worker(Devices.RemoteAccessLeases)

      assert {:ok, recovered} = Provisioning.get_delivery(operator_session(device), delivery.id)
      assert recovered.state == :indeterminate
      assert recovered.lease_withdrawn_at
    end)
  end

  test "a timer firing while the provisioning worker is down is reconciled when it starts" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:47"})
    {delivery, lease} = running_delivery(device)

    restart_worker(Provisioning, fn ->
      send(Devices.RemoteAccessLeases, {:remote_access_lease_expired, lease.id})
      Devices.sync_remote_access_leases()
      refute Devices.remote_access_lease_active?(lease.id)
    end)

    assert {:ok, recovered} = Provisioning.get_delivery(operator_session(device), delivery.id)
    assert recovered.state == :indeterminate
    assert recovered.lease_withdrawn_at
  end

  test "a terminal delivery invalidates its credential before lease cleanup" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:45"})
    {delivery, lease} = running_delivery(device)
    token = Nixstasis.Devices.FrpsToken.for_heartbeat(Devices.get_device!(device.id))
    {:ok, _} = Nixstasis.Domain.update_provisioning_delivery(delivery, %{state: :succeeded})
    refute Devices.remote_access_lease_active?(lease.id)
    assert {:error, :inactive_authorization} = Nixstasis.Devices.FrpsToken.verify(token)
    restart_worker(Devices.RemoteAccessLeases)
    refute Devices.get_device!(device.id).remote_access_requested
    assert {:ok, recovered} = Provisioning.get_delivery(operator_session(device), delivery.id)
    assert recovered.state == :succeeded
    assert recovered.lease_withdrawn_at
  end

  for phase <- [:upload, :poll] do
    test "a late #{phase} response preserves the expiry recorded during recovery" do
      device = device_fixture(%{})
      session = operator_session(device)
      parent = self()
      :ok = Phoenix.PubSub.subscribe(Nixstasis.PubSub, "provisioning_audit")

      recover = fn phase ->
        if phase == unquote(phase) do
          lease = Repo.get_by!(Devices.RemoteAccessLease, device_id: device.id, owner_kind: "provisioning")

          expire_during_restart(lease)
          {:ok, recorded} = Provisioning.get_delivery(session, lease.owner_id)
          send(parent, {:recovered, recorded})
        end
      end

      assert {:ok, returned} =
               Provisioning.deliver(session, device.id, "bundle",
                 readiness_fun: readiness_success_fun(),
                 submit_fun: fn _, _, _ ->
                   recover.(:upload)
                   {:ok, %{job_id: "late", job_url: "/api/jobs/late", state: "running"}}
                 end,
                 get_job_fun: fn _, _ ->
                   recover.(:poll)
                   {:ok, %{"id" => "late", "state" => "succeeded", "result" => %{}}}
                 end
               )

      assert_receive {:recovered, recorded}
      assert recorded.lease_withdrawn_at
      assert returned.state == :indeterminate
      assert returned.lease_withdrawn_at == recorded.lease_withdrawn_at
      assert returned.error == recorded.error
      assert_receive {:provisioning_audit, %{action: :bootstrap_lease_expired}}
      refute_received {:provisioning_audit, %{action: :bootstrap_lease_expired}}
    end
  end

  test "a terminal response cannot complete a delivery whose lease expired during the request" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:07"})

    assert {:ok, delivery} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _, _, _ ->
                 {:ok, %{job_id: "expiring", job_url: "/api/jobs/expiring", state: "running"}}
               end,
               get_job_fun: fn _, _ ->
                 expire_lease(device)
                 {:ok, %{"id" => "expiring", "state" => "succeeded", "result" => %{}}}
               end
             )

    assert delivery.state == :indeterminate
    assert delivery.job_state == "running"
    assert delivery.lease_withdrawn_at
    refute delivery.completed_at
    refute Devices.get_device!(device.id).remote_access_requested
  end

  test "marks a delivery indeterminate when its route lease expires before the first poll" do
    device = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:06"})

    assert {:ok, %{state: :indeterminate, lease_withdrawn_at: withdrawn_at}} =
             Provisioning.deliver(operator_session(device), device.id, "bundle",
               filename: "config-bundle.tar.gz",
               readiness_fun: readiness_success_fun(),
               submit_fun: fn _url, _body, _filename ->
                 expire_lease(device)
                 {:ok, %{job_id: "job-expiring", job_url: "/api/jobs/job-expiring", state: "running"}}
               end,
               get_job_fun: fn _url, _opts -> flunk("must not poll after lease expiry") end
             )

    assert withdrawn_at
    refute Devices.get_device!(device.id).remote_access_requested
  end

  test "rejects unauthorized and unapproved devices before opening a lease" do
    pending = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:04", approval_status: :pending})
    unauthorized = device_fixture(%{mac_address: "AA:BB:CC:DD:EE:05"})

    assert {:error, :device_not_approved} =
             Provisioning.deliver(operator_session(pending), pending.id, "config = true\n")

    assert {:error, :unauthorized} =
             Provisioning.deliver(operator_session(pending), unauthorized.id, "config = true\n")

    refute Devices.get_device!(pending.id).remote_access_requested
    refute Devices.get_device!(unauthorized.id).remote_access_requested
  end

  defp expire_during_restart(lease) do
    restart_worker(Devices.RemoteAccessLeases, fn ->
      Repo.update_all(from(l in Devices.RemoteAccessLease, where: l.id == ^lease.id),
        set: [expires_at: DateTime.add(DateTime.utc_now(), -1, :second)]
      )
    end)
  end

  defp expire_lease(device) do
    lease = Repo.get_by!(Devices.RemoteAccessLease, device_id: device.id, owner_kind: "provisioning")
    :ok = Devices.expire_remote_access_lease(lease.id)
  end

  defp interrupted_withdrawal(device) do
    {delivery, lease} = running_delivery(device)

    # The caller stopped after recording withdrawal but before closing its lease.
    {:ok, withdrawn} =
      Nixstasis.Domain.update_provisioning_delivery(delivery, %{
        state: :indeterminate,
        lease_withdrawn_at: DateTime.add(DateTime.utc_now(), -1, :second)
      })

    refute Devices.remote_access_lease_active?(lease.id)
    assert Devices.get_device!(device.id).remote_access_requested
    {withdrawn, lease}
  end

  defp submitting_delivery(device) do
    {:ok, delivery} =
      Nixstasis.Domain.create_provisioning_delivery(%{
        device_id: device.id,
        attempt_id: Ecto.UUID.generate(),
        artifact_sha256: Base.encode16(:crypto.hash(:sha256, "bundle"), case: :lower),
        artifact_filename: "config.toml",
        artifact_size: 6,
        state: :submitting,
        actor_id: "operator@example.invalid",
        started_at: DateTime.utc_now()
      })

    delivery
  end

  defp running_delivery(device) do
    {:ok, delivery} =
      Nixstasis.Domain.update_provisioning_delivery(
        submitting_delivery(device),
        %{
          state: :running,
          job_id: "job-resume",
          job_url: "https://bootstrap.example/api/jobs/job-resume",
          job_state: "running"
        }
      )

    {:ok, _, ref} =
      Devices.open_remote_access_lease(device,
        owner_kind: "provisioning",
        owner_id: delivery.id,
        owner: Process.whereis(Provisioning),
        audit_owner: delivery.actor_id,
        profile: "device-bootstrap",
        ttl_ms: 60_000
      )

    {delivery, Nixstasis.Devices.RemoteAccess.get(ref)}
  end

  defp readiness_success_fun do
    fn _url, _opts -> {:ok, 405} end
  end

  defp device_fixture(attrs) do
    {:ok, device} =
      Devices.create_device(
        Map.merge(
          %{
            mac_address: "AA:BB:CC:DD:EE:FF",
            product_name: "atom-bootstrap",
            approval_status: :approved,
            last_seen_at: DateTime.utc_now()
          },
          attrs
        )
      )

    device
  end

  defp operator_session(device) do
    %{
      "device_permissions" => %{
        "can_remote_access" => true,
        "device_ids" => [device.id]
      },
      "operator_context" => %{"subject" => "operator@example.invalid"}
    }
  end
end
