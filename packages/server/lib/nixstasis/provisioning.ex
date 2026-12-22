defmodule Nixstasis.Provisioning do
  @moduledoc """
  Delivers one complete first-boot provisioning artifact through the authorized FRP route.

  The action never unpacks or mutates an artifact locally. It owns operator
  authorization, the leased `device-bootstrap` route, bounded submission and
  polling, durable delivery state, and lease withdrawal after a terminal result.
  """

  use GenServer

  require Ash.Query
  require Logger

  alias Nixstasis.Devices
  alias Nixstasis.Devices.Device
  alias Nixstasis.Devices.RemoteAccess
  alias Nixstasis.Domain
  alias Nixstasis.Provisioning.Artifact
  alias Nixstasis.Provisioning.Audit
  alias Nixstasis.Provisioning.Delivery
  alias Nixstasis.Provisioning.HTTPClient
  alias NixstasisWeb.Permissions

  @name __MODULE__
  @route_profile "device-bootstrap"
  @default_base_domain "example.com"
  @default_readiness_timeout_ms 60_000
  @default_readiness_interval_ms 500
  @default_readiness_backoff_ms 250
  @readiness_method_not_allowed_status 405
  @default_poll_timeout_ms 5 * 60 * 1_000
  @default_poll_interval_ms 500
  @default_retry_backoff_ms 250
  @default_request_timeout_ms 30_000
  @default_conflict_retries 2
  @max_job_payload_size HTTPClient.max_response_size()
  @provisioning_timeout_ms @default_readiness_timeout_ms + @default_poll_timeout_ms
  @server_call_timeout_ms @provisioning_timeout_ms + @default_request_timeout_ms + 10_000
  @active_states [:submitting, :submitted, :running]
  @job_states ~w(submitted running succeeded failed)

  @type delivery_result :: {:ok, Delivery.t()} | {:error, term()}

  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, name: @name)
  end

  @doc """
  Starts or resumes one explicitly authorized bootstrap attempt.

  Reusing an `:attempt_id` returns the recorded outcome or resumes polling under
  the original lease. A retry never renews the lease. An indeterminate delivery
  without an explicit attempt ID returns `{:error, {:reconciliation_required, delivery}}`
  so the operator can reconcile it before starting another attempt.
  """
  @spec deliver(map(), String.t(), binary(), keyword()) :: delivery_result()
  def deliver(session, device_id, artifact, opts \\ []) do
    timeout =
      opts
      |> Keyword.get(:call_timeout, @server_call_timeout_ms)
      |> max(1)
      |> min(@server_call_timeout_ms)

    GenServer.call(@name, {:deliver, session, device_id, artifact, opts}, timeout)
  end

  @doc "Returns a delivery visible to the authorized operator."
  def get_delivery(session, delivery_id) do
    with {:ok, delivery} <- fetch_delivery(delivery_id),
         {:ok, _device} <- authorized_device(session, delivery.device_id) do
      {:ok, delivery}
    end
  end

  @doc "Withdraws a retained indeterminate lease without submitting another artifact."
  def withdraw_delivery(session, delivery_id) do
    with {:ok, delivery} <- get_delivery(session, delivery_id) do
      # A retained lease belongs to the delivery. An unrelated upload must
      # never hold up its withdrawal in the serialized delivery process.
      if delivery.state in @active_states and is_nil(delivery.lease_withdrawn_at) do
        {:error, {:existing_delivery, delivery}}
      else
        with {:ok, _} <- withdraw_lease(delivery, delivery.actor_id, :bootstrap_lease_withdrawn, %{}), do: :ok
      end
    end
  end

  @doc false
  def reset do
    GenServer.call(@name, :reset)
  end

  @doc false
  def max_artifact_size, do: Artifact.max_size()

  @doc "Serializes a delivery without exposing artifact bytes."
  def data(%Delivery{} = delivery) do
    %{
      id: delivery.id,
      device_id: delivery.device_id,
      attempt_id: delivery.attempt_id,
      artifact_sha256: delivery.artifact_sha256,
      artifact_filename: delivery.artifact_filename,
      artifact_size: delivery.artifact_size,
      state: Atom.to_string(delivery.state),
      job_id: delivery.job_id,
      job_url: delivery.job_url,
      job_state: delivery.job_state,
      current_step: delivery.current_step,
      events: Map.get(delivery.job_payload, "events", []),
      result: delivery.result,
      error: delivery.error,
      rollback_status: delivery.rollback_status,
      started_at: delivery.started_at,
      completed_at: delivery.completed_at,
      lease_withdrawn_at: delivery.lease_withdrawn_at
    }
    |> Enum.reject(fn {_key, value} -> is_nil(value) end)
    |> Map.new()
  end

  @doc false
  def route_url(%Device{} = device) do
    case Application.get_env(:nixstasis, :provisioning_base_url) do
      base when is_binary(base) and base != "" ->
        String.trim_trailing(base, "/")

      _ ->
        base_domain = Application.get_env(:nixstasis, :base_domain, @default_base_domain)

        "https://#{Nixstasis.Devices.FrpsToken.device_name(device.id)}-provisioning.#{String.trim(to_string(base_domain), ".")}"
    end
  end

  @impl true
  def init(_opts), do: {:ok, nil, {:continue, :reconcile_lease_expiries}}

  @impl true
  def handle_continue(:reconcile_lease_expiries, state) do
    reconcile_lease_expiries()

    # Only this worker serializes delivery creation. A manager restart can race a live lease request.
    Enum.each(RemoteAccess.unleased_delivery_ids(@active_states), &recover_unleased_delivery/1)

    Enum.each(RemoteAccess.pending_revocation_ids(), &Devices.close_remote_access_lease/1)
    {:noreply, state}
  end

  @impl true
  def handle_call({:deliver, session, device_id, bytes, opts}, _from, state) do
    {:reply, deliver_request(session, device_id, bytes, opts), state}
  end

  def handle_call(:reset, _from, _state) do
    Enum.each(RemoteAccess.for_kind("provisioning"), fn lease ->
      Devices.close_remote_access_lease(lease.id)
    end)

    {:reply, :ok, nil}
  end

  @impl true
  def handle_info({:remote_access_lease_expired, lease_ref}, state) do
    case RemoteAccess.get(lease_ref) do
      %{owner_kind: "provisioning", owner_id: delivery_id} ->
        record_lease_expiry(delivery_id)
        {:noreply, state}

      _ ->
        {:noreply, state}
    end
  end

  def handle_info(_message, state), do: {:noreply, state}

  defp deliver_request(session, device_id, bytes, opts) do
    with {:ok, device} <- fetch_device(device_id),
         {:ok, _authorized_device} <- authorized_device(session, device.id),
         :ok <- ensure_approved(device),
         :ok <- ensure_online(device),
         {:ok, actor_id} <- Permissions.actor_id(session),
         {:ok, artifact} <- Artifact.prepare(bytes, Keyword.get(opts, :filename, "config.toml")),
         {:ok, attempt_id} <- normalize_attempt_id(Keyword.get(opts, :attempt_id)) do
      choose_delivery(device, artifact, attempt_id, actor_id, opts)
    else
      {:error, reason} ->
        Audit.emit(:bootstrap_rejected, actor_id(session), %{device_id: device_id, reason: inspect(reason)})
        {:error, reason}
    end
  end

  defp choose_delivery(device, artifact, attempt_id, actor_id, opts) do
    deliveries = list_deliveries(device.id, artifact.sha256)

    case existing_action(deliveries, attempt_id) do
      {:return, delivery} -> {:ok, delivery}
      {:error, reason} -> {:error, reason}
      {:resume, delivery} -> resume_delivery(delivery, actor_id, opts)
      :new -> start_delivery(device, artifact, attempt_id, actor_id, opts)
    end
  end

  defp existing_action(deliveries, attempt_id) do
    matching = Enum.find(deliveries, &(not is_nil(attempt_id) and &1.attempt_id == attempt_id))

    cond do
      matching && matching.state in [:succeeded, :failed, :indeterminate] ->
        {:return, matching}

      matching && matching.state in @active_states ->
        {:resume, matching}

      matching ->
        {:error, {:existing_delivery, matching}}

      Enum.find(deliveries, &(&1.state == :succeeded)) ->
        {:return, Enum.find(deliveries, &(&1.state == :succeeded))}

      active = Enum.find(deliveries, &(&1.state in @active_states)) ->
        {:resume, active}

      indeterminate = Enum.find(deliveries, &(&1.state == :indeterminate)) ->
        if is_binary(attempt_id) do
          :new
        else
          {:error, {:reconciliation_required, indeterminate}}
        end

      true ->
        require_new_attempt(deliveries, attempt_id)
    end
  end

  defp require_new_attempt([], _attempt_id), do: :new
  defp require_new_attempt(_deliveries, nil), do: {:error, :new_attempt_required}
  defp require_new_attempt(_deliveries, _attempt_id), do: :new

  defp start_delivery(device, artifact, attempt_id, actor_id, opts) do
    attrs = %{
      device_id: device.id,
      attempt_id: attempt_id || Ecto.UUID.generate(),
      artifact_sha256: artifact.sha256,
      artifact_filename: artifact.filename,
      artifact_size: artifact.size,
      state: :submitting,
      actor_id: actor_id,
      started_at: DateTime.utc_now()
    }

    case Domain.create_provisioning_delivery(attrs) do
      {:ok, delivery} ->
        case open_bootstrap_lease(device, Keyword.put(opts, :audit_owner, actor_id), delivery.id) do
          {:ok, _updated_device, _lease_ref} ->
            Audit.emit(:bootstrap_started, actor_id, delivery_attributes(delivery))

            if lease_active?(delivery.id) do
              execute_delivery(delivery, device, artifact, actor_id, opts)
            else
              finish_failed(delivery, actor_id, "remote-access lease expired before upload")
            end

          {:error, reason} ->
            finish_failed(delivery, actor_id, "could not open remote-access lease: #{inspect(reason)}")
        end

      {:error, reason} ->
        Audit.emit(:bootstrap_rejected, actor_id, %{device_id: device.id, reason: inspect(reason)})
        {:error, reason}
    end
  end

  defp resume_delivery(delivery, actor_id, opts) do
    case ensure_lease(delivery) do
      :ok when is_binary(delivery.job_url) ->
        poll_delivery(delivery, actor_id, opts)

      :ok ->
        finish_indeterminate(delivery, actor_id, "delivery has no job URL to poll")

      result ->
        result
    end
  end

  defp execute_delivery(delivery, device, artifact, actor_id, opts) do
    base_url = Keyword.get(opts, :base_url, route_url(device))
    post_url = join_url(base_url, "/api/config")
    submit_fun = Keyword.get(opts, :submit_fun, default_submit_fun(opts))

    case wait_for_route_readiness(base_url, opts) do
      :ok ->
        submit = fn ->
          if lease_active?(delivery.id),
            do: submit_fun.(post_url, artifact.bytes, artifact.filename),
            else: {:error, :lease_expired}
        end

        submit_delivery(delivery, actor_id, base_url, submit, opts)

      {:error, reason} ->
        finish_failed(delivery, actor_id, "bootstrap route readiness failed: #{inspect(reason)}")
    end
  end

  defp submit_delivery(delivery, actor_id, base_url, submit, opts) do
    case submit_with_conflict_retries(submit, opts) do
      {:error, :lease_expired} ->
        finish_failed(delivery, actor_id, "remote-access lease expired before upload")

      {:ok, response} ->
        handle_accepted_upload(delivery, actor_id, response, base_url, opts)

      {:error, {:response_too_large, status, max_bytes}} when status == 202 or status >= 500 ->
        finish_indeterminate(
          delivery,
          actor_id,
          "ambiguous provisioning service HTTP #{status}: response exceeded #{max_bytes}-byte receive limit"
        )

      {:error, {:response_too_large, status, max_bytes}} ->
        finish_failed(
          delivery,
          actor_id,
          "provisioning service HTTP #{status} response exceeded #{max_bytes}-byte receive limit"
        )

      {:error, {:http, 409, message}} ->
        finish_failed(delivery, actor_id, "provisioning service rejected the submission: #{message}")

      {:error, {:http, status, message}} when status >= 500 ->
        finish_indeterminate(delivery, actor_id, "ambiguous provisioning service HTTP #{status}: #{message}")

      {:error, {:transport, reason}} ->
        finish_indeterminate(delivery, actor_id, "ambiguous upload transport error: #{inspect(reason)}")

      {:error, reason} ->
        finish_failed(delivery, actor_id, "submission failed: #{inspect(reason)}")
    end
  end

  defp handle_accepted_upload(delivery, actor_id, response, base_url, opts) do
    with {:ok, submission} <- normalize_submission(response, base_url),
         {:updated, delivery} <- update_open_delivery(delivery.id, submission_attributes(submission)) do
      cond do
        is_binary(submission.job_url) ->
          poll_delivery(delivery, actor_id, opts)

        not lease_active?(delivery.id) ->
          finish_expired(delivery, actor_id, "remote-access lease expired during upload")

        submission.state == "failed" ->
          finish_failed(delivery, actor_id, submission_error(submission.payload))

        true ->
          finish_indeterminate(delivery, actor_id, "accepted response did not include job_url")
      end
    else
      {:ok, _withdrawn} = result -> result
      {:error, reason} -> finish_indeterminate(delivery, actor_id, "invalid accepted response: #{inspect(reason)}")
    end
  end

  defp submission_attributes(submission) do
    # A terminal delivery would invalidate the lease before we can verify the job.
    %{
      state: if(submission.state == "running", do: :running, else: :submitted),
      job_id: submission.job_id,
      job_url: submission.job_url,
      job_state: submission.state,
      job_payload: submission.payload
    }
  end

  defp wait_for_route_readiness(base_url, opts) do
    readiness_fun = Keyword.get(opts, :readiness_fun, &HTTPClient.probe/2)
    readiness_url = join_url(base_url, "/api/config")
    deadline = readiness_now(opts) + readiness_timeout(opts)

    wait_for_route_readiness_until(readiness_fun, readiness_url, opts, deadline, 0, nil)
  end

  defp wait_for_route_readiness_until(readiness_fun, url, opts, deadline, attempt, last_reason) do
    with remaining when remaining > 0 <- deadline - readiness_now(opts),
         result = readiness_fun.(url, request_timeout_ms: min(request_timeout(opts), remaining)),
         remaining when remaining > 0 <- deadline - readiness_now(opts) do
      case result do
        {:ok, status} when status in 200..299 or status == @readiness_method_not_allowed_status ->
          :ok

        _ ->
          reason = readiness_failure_reason(result)
          sleep_fun(opts).(min(readiness_delay(attempt, opts), remaining))
          wait_for_route_readiness_until(readiness_fun, url, opts, deadline, attempt + 1, reason)
      end
    else
      _ -> {:error, {:timeout, last_reason || :not_ready}}
    end
  end

  defp readiness_failure_reason({:ok, status}), do: {:http, status}
  defp readiness_failure_reason({:error, reason}), do: reason
  defp readiness_failure_reason(other), do: {:invalid_response, inspect(other)}

  defp submit_with_conflict_retries(submit, opts, attempt \\ 0) do
    case submit.() do
      {:error, {:http, 409, _message}} = error ->
        max_retries =
          opts
          |> Keyword.get(:conflict_retries, @default_conflict_retries)
          |> max(0)
          |> min(@default_conflict_retries)

        if attempt < max_retries do
          sleep_fun(opts).(retry_delay(attempt, opts))
          submit_with_conflict_retries(submit, opts, attempt + 1)
        else
          error
        end

      result ->
        result
    end
  end

  defp poll_delivery(delivery, actor_id, opts) do
    deadline = poll_now(opts) + poll_timeout(opts)
    poll_delivery_until_deadline(delivery, actor_id, opts, deadline, nil)
  end

  defp poll_delivery_until_deadline(delivery, actor_id, opts, deadline, reason) do
    get_job_fun = Keyword.get(opts, :get_job_fun, &HTTPClient.get_job/2)

    # A resumed delivery can lose its original lease during the request.
    with {:ok, remaining} <- poll_budget(delivery, opts, deadline),
         result = get_job_fun.(delivery.job_url, request_timeout_ms: min(request_timeout(opts), remaining)),
         {:ok, _} <- poll_budget(delivery, opts, deadline) do
      handle_poll_response(result, delivery, actor_id, opts, deadline)
    else
      :lease_expired -> finish_expired(delivery, actor_id, "remote-access lease expired while polling")
      :deadline_exceeded -> poll_expired(delivery, actor_id, reason)
    end
  end

  defp poll_budget(delivery, opts, deadline) do
    with true <- lease_active?(delivery.id),
         remaining when remaining > 0 <- deadline - poll_now(opts) do
      {:ok, remaining}
    else
      false -> :lease_expired
      _ -> :deadline_exceeded
    end
  end

  defp poll_expired(delivery, actor_id, nil),
    do: finish_indeterminate(delivery, actor_id, "job polling deadline exceeded")

  defp poll_expired(delivery, actor_id, reason),
    do: finish_indeterminate(delivery, actor_id, "job polling outcome is unknown: #{inspect(reason)}")

  defp handle_poll_response(result, delivery, actor_id, opts, deadline) do
    case result do
      {:ok, payload} ->
        case normalize_job(payload, delivery.job_id) do
          {:ok, job} ->
            apply_job_response(job, delivery, actor_id, opts, deadline)

          {:error, reason} ->
            poll_again(delivery, actor_id, opts, deadline, reason)
        end

      {:error, {:http, 404, message}} ->
        finish_failed(delivery, actor_id, "provisioning job was not found: #{message}")

      {:error, {:response_too_large, 404, max_bytes}} ->
        finish_failed(
          delivery,
          actor_id,
          "provisioning job was not found: response exceeded #{max_bytes}-byte receive limit"
        )

      {:error, reason} ->
        poll_again(delivery, actor_id, opts, deadline, reason)
    end
  end

  defp apply_job_response(job, delivery, actor_id, opts, deadline) do
    # A terminal state invalidates the lease. Commit it with the job details and withdrawal.
    case job_attributes(job) do
      %{state: :failed} = attrs ->
        finish_failed(delivery, actor_id, job_error(job), attrs)

      %{state: :succeeded} = attrs ->
        finish_succeeded(delivery, actor_id, attrs)

      %{state: state} = attrs when state in [:submitted, :running] ->
        with {:updated, updated} <- update_open_delivery(delivery.id, attrs) do
          poll_again(updated, actor_id, opts, deadline, nil)
        end
    end
  end

  defp poll_again(delivery, actor_id, opts, deadline, reason) do
    delay = min(poll_delay(opts), max(0, deadline - poll_now(opts)))
    sleep_fun(opts).(delay)
    poll_delivery_until_deadline(delivery, actor_id, opts, deadline, reason)
  end

  defp poll_now(opts), do: Keyword.get(opts, :poll_clock_fun, &monotonic_ms/0).()

  defp lease_active?(delivery_id), do: RemoteAccess.active_for_owner?("provisioning", delivery_id)

  defp finish_expired(delivery, actor_id, message) do
    revoke_lease(delivery.id)
    record_lease_expiry(delivery.id, actor_id, message)
  end

  @doc "Reconciles missed withdrawals when either worker restarts."
  def reconcile_lease_expiries do
    Enum.each(RemoteAccess.revoked_delivery_ids(), &record_lease_expiry/1)
  end

  defp record_lease_expiry(delivery_id, actor_id \\ nil, message \\ "remote-access lease expired while provisioning") do
    with {:updated, updated} <- update_open_delivery(delivery_id, &expiry_attributes(&1, message)) do
      Audit.emit(:bootstrap_lease_expired, actor_id || updated.actor_id, delivery_attributes(updated))
      if actor_id, do: Audit.emit(:bootstrap_indeterminate, actor_id, delivery_attributes(updated))
      {:ok, updated}
    end
  end

  defp expiry_attributes(delivery, message) do
    attrs = %{lease_withdrawn_at: DateTime.utc_now()}

    if delivery.state in @active_states do
      Map.merge(attrs, %{state: :indeterminate, error: truncate(message)})
    else
      attrs
    end
  end

  defp delivery_lease_ref(delivery_id) do
    case RemoteAccess.for_owner("provisioning", delivery_id) do
      %{id: ref} -> ref
      nil -> nil
    end
  end

  defp open_bootstrap_lease(device, opts, delivery_id) do
    lease_opts = [
      owner: self(),
      owner_kind: "provisioning",
      owner_id: delivery_id,
      profile: @route_profile,
      audit_owner: Keyword.get(opts, :audit_owner)
    ]

    lease_opts =
      case Keyword.fetch(opts, :lease_ttl_ms) do
        {:ok, ttl_ms} when is_integer(ttl_ms) -> Keyword.put(lease_opts, :ttl_ms, max(1, min(ttl_ms, 3_600_000)))
        _ -> lease_opts
      end

    Devices.open_remote_access_lease(device, lease_opts)
  end

  defp ensure_lease(delivery) do
    case delivery_lease_ref(delivery.id) do
      ref when is_binary(ref) ->
        if Devices.remote_access_lease_active?(ref) do
          :ok
        else
          record_lease_expiry(delivery.id)
          {:error, :inactive_authorization}
        end

      nil ->
        recover_unleased_delivery(delivery.id)
    end
  end

  defp recover_unleased_delivery(id) do
    message = "provisioning interrupted before lease acquisition"

    with {:updated, delivery} <- update_open_delivery(id, &expiry_attributes(&1, message)) do
      Audit.emit(:bootstrap_indeterminate, delivery.actor_id, delivery_attributes(delivery))
      {:ok, delivery}
    end
  end

  defp finish_succeeded(delivery, actor_id, attrs) do
    case initial_bootstrap_reapply(attrs.result) do
      {:present, value} when value != false ->
        message = "provisioning service returned invalid result.reapply value: #{inspect(value)}"
        finish_indeterminate(delivery, actor_id, message, attrs)

      _ ->
        withdraw_lease(delivery, actor_id, :bootstrap_succeeded, Map.put(attrs, :completed_at, DateTime.utc_now()))
    end
  end

  defp finish_failed(delivery, actor_id, message, attrs \\ %{}) do
    attrs = Map.merge(attrs, %{state: :failed, error: truncate(message), completed_at: DateTime.utc_now()})
    withdraw_lease(delivery, actor_id, :bootstrap_failed, attrs)
  end

  defp withdraw_lease(delivery, actor_id, event, attrs) do
    attrs = Map.put(attrs, :lease_withdrawn_at, DateTime.utc_now())

    # A previous caller may have stopped after recording withdrawal but before revoking the lease.
    with {status, saved} when status in [:updated, :ok] <- update_open_delivery(delivery.id, attrs) do
      revoke_lease(saved.id)
      if status == :updated, do: Audit.emit(event, actor_id, delivery_attributes(saved))
      {:ok, saved}
    end
  end

  defp finish_indeterminate(delivery, actor_id, message, attrs \\ %{}) do
    attrs = Map.merge(attrs, %{state: :indeterminate, error: truncate(message)})

    with {:updated, updated} <- update_open_delivery(delivery.id, attrs) do
      Audit.emit(:bootstrap_indeterminate, actor_id, delivery_attributes(updated))
      {:ok, updated}
    end
  end

  defp revoke_lease(delivery_id) do
    case RemoteAccess.for_owner("provisioning", delivery_id) do
      %{id: ref, revoked_at: nil} -> :ok = Devices.close_remote_access_lease(ref)
      _ -> :ok
    end
  end

  defp fetch_device(device_id) do
    case Devices.get_device(device_id) do
      {:ok, %Device{} = device} -> {:ok, device}
      _ -> {:error, :not_found}
    end
  end

  defp authorized_device(session, device_id) do
    case Devices.get_device(device_id) do
      {:ok, %Device{} = device} ->
        if Permissions.can_remote_access_device?(Permissions.device_permissions(session), device.id) do
          {:ok, device}
        else
          {:error, :unauthorized}
        end

      _ ->
        {:error, :not_found}
    end
  end

  defp ensure_approved(%Device{approval_status: :approved}), do: :ok
  defp ensure_approved(_device), do: {:error, :device_not_approved}

  defp ensure_online(%Device{} = device) do
    if Devices.online?(device), do: :ok, else: {:error, :device_offline}
  end

  defp actor_id(session) do
    case Permissions.actor_id(session) do
      {:ok, actor_id} -> actor_id
      {:error, _reason} -> "unknown-operator"
    end
  end

  defp normalize_attempt_id(nil), do: {:ok, nil}

  defp normalize_attempt_id(attempt_id) when is_binary(attempt_id) do
    case Ecto.UUID.cast(attempt_id) do
      {:ok, normalized} -> {:ok, normalized}
      :error -> {:error, :invalid_attempt_id}
    end
  end

  defp normalize_attempt_id(_attempt_id), do: {:error, :invalid_attempt_id}

  defp fetch_delivery(delivery_id) do
    case Domain.get_provisioning_delivery(delivery_id) do
      {:ok, %Delivery{} = delivery} -> {:ok, delivery}
      _ -> {:error, :not_found}
    end
  end

  defp list_deliveries(device_id, sha256) do
    Delivery
    |> Ash.Query.filter(device_id == ^device_id and artifact_sha256 == ^sha256)
    |> Ash.Query.sort(inserted_at: :desc)
    |> Ash.read!(domain: Domain)
  end

  # Recovery can withdraw a lease while a request is in flight. Only the writer
  # that changed the row may continue processing or emit events after commit.
  defp update_open_delivery(id, attrs) when is_map(attrs), do: update_open_delivery(id, fn _ -> attrs end)

  defp update_open_delivery(id, attrs_for) do
    {:ok, result} =
      Ash.transact(Delivery, fn ->
        delivery =
          Delivery
          |> Ash.Query.filter(id == ^id)
          |> Ash.Query.lock(:for_update)
          |> Ash.read_one!(domain: Domain)

        cond do
          is_nil(delivery) -> :missing
          delivery.lease_withdrawn_at -> {:ok, delivery}
          true -> {:updated, update_delivery(delivery, attrs_for.(delivery))}
        end
      end)

    if result == :missing, do: {:error, :not_found}, else: result
  end

  defp update_delivery(%Delivery{} = delivery, attrs) do
    case Domain.update_provisioning_delivery(delivery, attrs) do
      {:ok, updated} ->
        updated

      {:error, reason} ->
        Logger.error("failed to update provisioning delivery", delivery_id: delivery.id, error: inspect(reason))
        raise "provisioning delivery update failed: #{inspect(reason)}"
    end
  end

  defp normalize_submission(payload, base_url) when is_map(payload) do
    job_id = value(payload, "job_id", :job_id)
    state = normalize_job_state(value(payload, "state", :state))
    job_url = value(payload, "job_url", :job_url)

    cond do
      not bounded_payload?(payload) ->
        {:error, :job_payload_too_large}

      not valid_job_id?(job_id) ->
        {:error, :invalid_job_id}

      state not in @job_states ->
        {:error, :invalid_job_state}

      state == "succeeded" and is_nil(job_url) ->
        {:error, :missing_job_url}

      is_nil(job_url) ->
        {:ok, %{job_id: job_id, job_url: nil, state: state, payload: payload}}

      true ->
        case resolve_job_url(base_url, job_url, job_id) do
          {:ok, resolved} -> {:ok, %{job_id: job_id, job_url: resolved, state: state, payload: payload}}
          error -> error
        end
    end
  end

  defp normalize_submission(_payload, _base_url), do: {:error, :invalid_submission}

  defp normalize_job(payload, fallback_job_id) when is_map(payload) do
    state = normalize_job_state(value(payload, "state", :state))
    payload_job_id = value(payload, "id", :id)
    job_id = payload_job_id
    current_step = value(payload, "current_step", :current_step)
    result = value(payload, "result", :result)
    error = value(payload, "error", :error)
    rollback_status = value(payload, "rollback_status", :rollback_status)
    events = value(payload, "events", :events)

    if bounded_payload?(payload) and valid_job_id?(job_id) and job_id == fallback_job_id and state in @job_states and
         optional_string?(current_step) and optional_map?(result) and optional_string?(error) and
         optional_string?(rollback_status) and optional_list?(events) do
      {:ok,
       %{
         job_id: job_id,
         state: state,
         payload: payload,
         job_state: state,
         current_step: normalize_optional_string(current_step),
         result: result || %{},
         error: normalize_optional_string(error),
         rollback_status: normalize_optional_string(rollback_status)
       }}
    else
      {:error, :invalid_job_payload}
    end
  end

  defp normalize_job(_payload, _fallback_job_id), do: {:error, :invalid_job_payload}

  defp job_attributes(job) do
    %{
      state: delivery_state(job.state),
      job_id: job.job_id,
      job_state: job.job_state,
      current_step: job.current_step,
      job_payload: job.payload,
      result: job.result,
      error: job.error,
      rollback_status: job.rollback_status
    }
  end

  defp submission_error(payload),
    do: value(payload, "error", :error) || "provisioning service reported a failed submission"

  defp job_error(job), do: job.error || "provisioning service reported a failed provisioning job"

  defp resolve_job_url(base_url, job_url, job_id) when is_binary(job_url) do
    uri = URI.parse(job_url)
    expected_path = "/api/jobs/#{job_id}"

    cond do
      uri.scheme || uri.host || uri.userinfo || uri.query || uri.fragment -> {:error, :invalid_job_url}
      uri.path != expected_path -> {:error, :invalid_job_url}
      true -> {:ok, URI.merge(String.trim_trailing(base_url, "/") <> "/", job_url) |> to_string()}
    end
  end

  defp resolve_job_url(_base_url, _job_url, _job_id), do: {:error, :invalid_job_url}

  defp delivery_state("submitted"), do: :submitted
  defp delivery_state("running"), do: :running
  defp delivery_state("succeeded"), do: :succeeded
  defp delivery_state("failed"), do: :failed

  defp normalize_job_state(value) when is_atom(value), do: Atom.to_string(value)
  defp normalize_job_state(value) when is_binary(value), do: value
  defp normalize_job_state(_value), do: nil

  defp valid_job_id?(value) when is_binary(value) do
    byte_size(value) in 1..128 and Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, value)
  end

  defp valid_job_id?(_value), do: false

  defp optional_string?(nil), do: true
  defp optional_string?(value), do: is_binary(value)

  defp initial_bootstrap_reapply(result) do
    cond do
      Map.has_key?(result, "reapply") -> {:present, Map.get(result, "reapply")}
      Map.has_key?(result, :reapply) -> {:present, Map.get(result, :reapply)}
      true -> :missing
    end
  end

  defp normalize_optional_string(nil), do: nil
  defp normalize_optional_string(value), do: truncate(value)

  defp optional_map?(nil), do: true
  defp optional_map?(value), do: is_map(value)

  defp optional_list?(nil), do: true
  defp optional_list?(value), do: is_list(value)

  defp bounded_payload?(payload) when is_map(payload) do
    case Jason.encode(payload) do
      {:ok, encoded} -> byte_size(encoded) <= @max_job_payload_size
      {:error, _reason} -> false
    end
  end

  defp bounded_payload?(_payload), do: false

  defp value(map, string_key, atom_key) do
    case Map.fetch(map, string_key) do
      {:ok, value} -> value
      :error -> Map.get(map, atom_key)
    end
  end

  defp join_url(base_url, path), do: String.trim_trailing(base_url, "/") <> path

  defp default_submit_fun(opts) do
    fn url, bytes, filename ->
      HTTPClient.submit(url, bytes, filename, request_timeout_ms: request_timeout(opts))
    end
  end

  defp request_timeout(opts) do
    opts
    |> Keyword.get(:request_timeout_ms, @default_request_timeout_ms)
    |> max(1)
    |> min(@default_request_timeout_ms)
  end

  defp readiness_timeout(opts) do
    opts
    |> Keyword.get(:readiness_timeout_ms, @default_readiness_timeout_ms)
    |> max(0)
    |> min(@default_readiness_timeout_ms)
  end

  defp readiness_delay(attempt, opts) do
    interval =
      opts
      |> Keyword.get(:readiness_interval_ms, @default_readiness_interval_ms)
      |> max(0)
      |> min(10_000)

    backoff =
      opts
      |> Keyword.get(:readiness_backoff_ms, @default_readiness_backoff_ms)
      |> max(0)
      |> min(10_000)

    min(interval + backoff * attempt, 10_000)
  end

  defp poll_timeout(opts) do
    opts
    |> Keyword.get(:poll_timeout_ms, @default_poll_timeout_ms)
    |> max(0)
    |> min(@default_poll_timeout_ms)
  end

  defp sleep_fun(opts), do: Keyword.get(opts, :sleep_fun, &Process.sleep/1)

  defp readiness_now(opts) do
    case Keyword.get(opts, :readiness_clock_fun) do
      clock when is_function(clock, 0) -> clock.()
      _ -> monotonic_ms()
    end
  end

  defp poll_delay(opts) do
    opts
    |> Keyword.get(:poll_interval_ms, @default_poll_interval_ms)
    |> max(0)
    |> min(10_000)
  end

  defp retry_delay(attempt, opts) do
    backoff =
      opts
      |> Keyword.get(:retry_backoff_ms, @default_retry_backoff_ms)
      |> max(0)
      |> min(10_000)

    backoff * (attempt + 1)
  end

  defp monotonic_ms, do: System.monotonic_time(:millisecond)

  defp truncate(message) when is_binary(message), do: String.slice(message, 0, 2_000)
  defp truncate(message), do: truncate(inspect(message))

  defp delivery_attributes(%Delivery{} = delivery) do
    %{
      delivery_id: delivery.id,
      device_id: delivery.device_id,
      attempt_id: delivery.attempt_id,
      artifact_sha256: delivery.artifact_sha256,
      state: delivery.state,
      job_id: delivery.job_id,
      error: delivery.error
    }
  end
end
