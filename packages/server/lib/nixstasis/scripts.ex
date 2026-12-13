defmodule Nixstasis.Scripts do
  @moduledoc """
  Validates drafts and coordinates atomic test and deployment runs across target devices.
  """

  alias Nixstasis.Devices
  alias Nixstasis.Devices.Device
  alias Nixstasis.Domain
  alias Nixstasis.Repo
  alias Nixstasis.Scripts.Audit
  alias Nixstasis.Scripts.Authorization
  require Ash.Query

  alias Nixstasis.Scripts.ScriptClientAction
  alias Nixstasis.Scripts.ScriptDeploymentRun
  alias Nixstasis.Scripts.ScriptDraft
  alias Nixstasis.Scripts.ScriptTestRun
  alias Nixstasis.Scripts.ScriptValidationRun
  alias Nixstasis.Scripts.ScriptVersion
  alias Nixstasis.Scripts.Validator

  @inline_script_payload_limit 4_096
  # Matches the Go client's API response receive budget so every queued script
  # remains downloadable through the deferred command-payload endpoint.
  @device_payload_limit 1_048_576
  @script_history_limit 50
  @script_client_action_limit 500
  @script_target_limit 250

  def list_drafts, do: Domain.list_script_drafts()

  @doc "Returns bounded, draft-scoped script history for the LiveView."
  def list_script_history(draft_id) do
    test_runs = list_script_test_runs_for_draft(draft_id)
    deployment_runs = list_script_deployment_runs_for_draft(draft_id)

    %{
      versions: list_script_versions_for_draft(draft_id),
      validation_runs: list_script_validation_runs_for_draft(draft_id),
      test_runs: test_runs,
      deployment_runs: deployment_runs,
      client_actions:
        list_script_client_actions_for_runs(
          Enum.map(test_runs, & &1.id),
          Enum.map(deployment_runs, & &1.id)
        )
    }
  end

  def list_script_versions_for_draft(draft_id) do
    ScriptVersion
    |> Ash.Query.filter(script_draft_id == ^draft_id)
    |> Ash.Query.sort(inserted_at: :desc)
    |> Ash.Query.limit(@script_history_limit)
    |> Ash.Query.select([:id, :script_draft_id, :version, :status, :inserted_at])
    |> Ash.read!(domain: Domain)
  end

  def list_script_validation_runs_for_draft(draft_id) do
    ScriptValidationRun
    |> Ash.Query.filter(script_draft_id == ^draft_id)
    |> Ash.Query.sort(inserted_at: :desc)
    |> Ash.Query.limit(@script_history_limit)
    |> Ash.Query.select([
      :id,
      :script_draft_id,
      :script_version_id,
      :status,
      :validated_at,
      :inserted_at
    ])
    |> Ash.read!(domain: Domain)
  end

  def list_script_test_runs_for_draft(draft_id) do
    ScriptTestRun
    |> Ash.Query.filter(script_draft_id == ^draft_id)
    |> Ash.Query.sort(inserted_at: :desc)
    |> Ash.Query.limit(@script_history_limit)
    |> Ash.Query.select([
      :id,
      :script_draft_id,
      :script_version_id,
      :status,
      :started_at,
      :completed_at,
      :inserted_at
    ])
    |> Ash.Query.load(:target_device_count)
    |> Ash.read!(domain: Domain)
  end

  def list_script_deployment_runs_for_draft(draft_id) do
    ScriptDeploymentRun
    |> Ash.Query.filter(script_draft_id == ^draft_id)
    |> Ash.Query.sort(inserted_at: :desc)
    |> Ash.Query.limit(@script_history_limit)
    |> Ash.Query.select([
      :id,
      :script_draft_id,
      :script_version_id,
      :status,
      :started_at,
      :completed_at,
      :inserted_at
    ])
    |> Ash.Query.load(:target_device_count)
    |> Ash.read!(domain: Domain)
  end

  def list_script_client_actions_for_runs([], []), do: %{}

  def list_script_client_actions_for_runs(test_run_ids, deployment_run_ids) do
    ScriptClientAction
    |> Ash.Query.filter(script_test_run_id in ^test_run_ids or script_deployment_run_id in ^deployment_run_ids)
    |> Ash.Query.sort(inserted_at: :desc)
    |> Ash.Query.limit(@script_client_action_limit)
    |> Ash.Query.select([
      :id,
      :device_id,
      :script_test_run_id,
      :script_deployment_run_id,
      :kind,
      :status,
      :command_ref,
      :payload_ref,
      :result_payload,
      :inserted_at
    ])
    |> Ash.read!(domain: Domain)
    |> Enum.map(&bound_client_action_payload/1)
    |> Enum.group_by(fn action ->
      {action.kind, action.script_test_run_id || action.script_deployment_run_id}
    end)
  end

  defp bound_client_action_payload(action) do
    %{action | result_payload: bound_result_payload(action.result_payload)}
  end

  defp bound_result_payload(payload) do
    {bounded, truncated, _remaining} = bound_payload(payload, @inline_script_payload_limit, 0)

    if truncated and is_map(bounded) do
      Map.put(bounded, "_truncated", true)
    else
      bounded
    end
  end

  defp bound_payload(_value, budget, _depth) when budget <= 0, do: {"…", true, 0}

  defp bound_payload(_value, _budget, depth) when depth >= 8, do: {"…", true, 0}

  defp bound_payload(value, budget, _depth) when is_binary(value) do
    if byte_size(value) <= budget do
      {value, false, budget - byte_size(value)}
    else
      bounded = truncate_binary(value, budget)
      {bounded, true, 0}
    end
  end

  defp bound_payload(value, budget, depth) when is_list(value) do
    {values, truncated, remaining, _count} =
      value
      |> Enum.reduce_while({[], false, budget, 0}, fn item, {items, truncated, remaining, count} ->
        if count >= 50 or remaining <= 0 do
          {:halt, {items, true, remaining, count}}
        else
          {bounded, item_truncated, item_remaining} = bound_payload(item, remaining, depth + 1)
          {:cont, {[bounded | items], truncated or item_truncated, item_remaining, count + 1}}
        end
      end)

    {Enum.reverse(values), truncated, remaining}
  end

  defp bound_payload(value, budget, depth) when is_map(value) do
    {entries, truncated, remaining, _count} =
      value
      |> Enum.reduce_while({%{}, false, budget, 0}, fn {key, item}, {map, truncated, remaining, count} ->
        if count >= 50 or remaining <= 0 do
          {:halt, {map, true, remaining, count}}
        else
          {bounded_key, key_truncated, key_remaining} = bound_payload(key, remaining, depth + 1)
          {bounded, item_truncated, item_remaining} = bound_payload(item, key_remaining, depth + 1)

          {:cont,
           {
             Map.put(map, bounded_key, bounded),
             truncated or key_truncated or item_truncated,
             item_remaining,
             count + 1
           }}
        end
      end)

    {entries, truncated or map_size(value) > map_size(entries), remaining}
  end

  defp bound_payload(value, budget, depth) when is_tuple(value) do
    count = min(tuple_size(value), 50)

    indices = if count == 0, do: [], else: 0..(count - 1)

    {values, truncated, remaining} =
      Enum.reduce(indices, {[], false, budget}, fn index, {items, truncated, remaining} ->
        {bounded, item_truncated, item_remaining} = bound_payload(elem(value, index), remaining, depth + 1)
        {[bounded | items], truncated or item_truncated, item_remaining}
      end)

    {List.to_tuple(Enum.reverse(values)), truncated or tuple_size(value) > count, remaining}
  end

  defp bound_payload(value, budget, _depth) do
    size = :erlang.external_size(value)

    if size <= budget do
      {value, false, budget - size}
    else
      {"~", true, 0}
    end
  end

  defp truncate_binary(_value, budget) when budget <= 0, do: ""

  defp truncate_binary(value, budget) do
    marker = "~"
    prefix_budget = budget - byte_size(marker)
    prefix = value |> String.slice(0, max(prefix_budget, 0)) |> trim_binary(prefix_budget)
    prefix <> marker
  end

  defp trim_binary(_value, budget) when budget <= 0, do: ""
  defp trim_binary(value, budget) when byte_size(value) <= budget, do: value

  defp trim_binary(value, budget) do
    value
    |> String.slice(0, String.length(value) - 1)
    |> trim_binary(budget)
  end

  @doc "Applies a workbench result inside the command transaction and returns its post-commit notification."
  def ingest_command_result(%Device{} = device, %{"type" => type, "payload_ref" => id}, result)
      when type in ["run_script", "install_script"] do
    resource = if type == "run_script", do: ScriptTestRun, else: ScriptDeploymentRun
    results = [Map.put(result, "device_id", device.id)]

    with {:ok, {_run, notify}} <- apply_results(resource, id, results, :device, device.id) do
      {:ok, notify}
    end
  end

  def create_draft(session, attrs) do
    with true <- Authorization.can_create?(session),
         {:ok, actor_id} <- Authorization.actor_id(session) do
      result = Domain.create_script_draft(attrs)
      audit_result(result, :draft_created, attrs, actor_id)
      result
    else
      false -> {:error, :unauthorized}
      {:error, reason} -> {:error, reason}
    end
  end

  def update_draft(session, %ScriptDraft{} = draft, attrs) do
    with true <- Authorization.can_edit?(session),
         {:ok, actor_id} <- Authorization.actor_id(session) do
      result = Domain.update_script_draft(draft, attrs)
      audit_result(result, :draft_updated, Map.merge(%{draft_id: draft.id}, attrs), actor_id)
      result
    else
      false -> {:error, :unauthorized}
      {:error, reason} -> {:error, reason}
    end
  end

  def render_draft(%ScriptDraft{front_matter: front_matter, body: body}),
    do: Validator.render_stary(front_matter, body)

  def validate_draft(session, %ScriptDraft{} = draft) do
    with true <- Authorization.can_validate?(session),
         {:ok, actor_id} <- Authorization.actor_id(session) do
      rendered = render_draft(draft)

      validation =
        with {:ok, version} <- draft_version(draft),
             rendered_content when is_binary(rendered_content) <- rendered,
             {:ok, payload} <- Validator.validate_content(rendered_content) do
          {:ok, version, payload}
        else
          {:error, reason} -> {:error, reason}
          _ -> {:error, "stary content could not be rendered"}
        end

      case validation do
        {:ok, version, payload} ->
          persist_validated_draft(draft, version, payload, actor_id)

        {:error, reason} ->
          record_failed_validation(draft, rendered, reason, actor_id)
      end
    else
      false -> {:error, :unauthorized}
      {:error, reason} -> {:error, reason}
    end
  end

  defp persist_validated_draft(%ScriptDraft{} = draft, version, payload, actor_id) do
    case get_or_create_script_version(draft, version, payload) do
      {:ok, script_version} ->
        with {:ok, _draft} <- Domain.update_script_draft(draft, %{status: :validated}),
             {:ok, result} <-
               Domain.create_script_validation_run(%{
                 script_draft_id: draft.id,
                 script_version_id: script_version.id,
                 status: :passed,
                 validated_at: DateTime.utc_now(),
                 front_matter: payload.front_matter,
                 rendered_content: script_version.rendered_content,
                 details: %{}
               }) do
          audit_result(
            result,
            :validation_passed,
            %{script_draft_id: draft.id, script_version_id: script_version.id},
            actor_id
          )

          broadcast_script(draft.id)
          {:ok, result}
        end

      {:error, reason} ->
        record_failed_validation(draft, payload.rendered_content, reason, actor_id)
    end
  end

  defp get_or_create_script_version(%ScriptDraft{} = draft, version, payload) do
    case find_script_version(draft.id, version) do
      {:error, reason} ->
        {:error, reason}

      nil ->
        Domain.create_script_version(%{
          script_draft_id: draft.id,
          version: version,
          status: :validated,
          front_matter: payload.front_matter,
          body: payload.body,
          rendered_content: payload.rendered_content
        })

      %ScriptVersion{rendered_content: rendered_content} = script_version
      when rendered_content == payload.rendered_content ->
        case script_version.status do
          :candidate -> Domain.update_script_version(script_version, %{status: :validated})
          _status -> {:ok, script_version}
        end

      %ScriptVersion{} ->
        {:error, "version #{version} already exists with different content"}
    end
  end

  defp find_script_version(draft_id, version) do
    case Domain.list_script_versions() do
      {:ok, versions} -> Enum.find(versions, &(&1.script_draft_id == draft_id and &1.version == version))
      {:error, reason} -> {:error, reason}
    end
  end

  defp record_failed_validation(%ScriptDraft{} = draft, rendered, reason, actor_id) do
    message = validation_error_message(reason)

    _result =
      Domain.create_script_validation_run(%{
        script_draft_id: draft.id,
        status: :failed,
        front_matter: draft.front_matter,
        rendered_content: validation_rendered_content(rendered),
        error_type: "validation",
        error_message: message,
        details: %{"reason" => message}
      })

    Audit.emit(:validation_failed, actor_id, %{script_draft_id: draft.id, reason: message})
    broadcast_script(draft.id)
    {:error, reason}
  end

  defp validation_rendered_content(rendered) when is_binary(rendered), do: rendered
  defp validation_rendered_content(_rendered), do: ""

  defp validation_error_message(reason) when is_binary(reason), do: reason
  defp validation_error_message(reason), do: inspect(reason)

  @doc "Returns the maximum number of script target devices accepted by queueing and retry."
  def script_target_limit, do: @script_target_limit

  @doc "Loads authorized test retry targets only after checking the SQL-derived target count."
  def retry_test_devices(session, run_id), do: retry_devices(session, ScriptTestRun, run_id, :test)

  @doc "Loads authorized deployment retry targets only after checking the SQL-derived target count."
  def retry_deployment_devices(session, run_id), do: retry_devices(session, ScriptDeploymentRun, run_id, :deploy)

  defp retry_devices(session, resource, run_id, capability) do
    with :ok <- check_capability(session, capability),
         {:ok, target_count} <- retry_target_count(resource, run_id),
         :ok <- ensure_target_limit(target_count),
         {:ok, target_ids} <- retry_target_ids(resource, run_id),
         {:ok, devices} <- reload_authorized_target_devices(session, target_ids) do
      {:ok, devices}
    end
  end

  defp check_capability(session, :test) do
    if Authorization.can_test?(session), do: :ok, else: {:error, :unauthorized}
  end

  defp check_capability(session, :deploy) do
    if Authorization.can_deploy?(session), do: :ok, else: {:error, :unauthorized}
  end

  defp retry_target_count(resource, run_id) do
    resource
    |> Ash.Query.filter(id == ^run_id)
    |> Ash.Query.select([:id])
    |> Ash.Query.load(:target_device_count)
    |> Ash.read(domain: Domain)
    |> case do
      {:ok, [%{target_device_count: count}]} when is_integer(count) -> {:ok, count}
      {:ok, []} -> {:error, :not_found}
      {:ok, _} -> {:error, :invalid_target_count}
      {:error, error} -> {:error, error}
    end
  end

  defp retry_target_ids(resource, run_id) do
    resource
    |> Ash.Query.filter(id == ^run_id)
    |> Ash.Query.select([:target_device_ids])
    |> Ash.read(domain: Domain)
    |> case do
      {:ok, [%{target_device_ids: target_ids}]} -> {:ok, target_ids}
      {:ok, []} -> {:error, :not_found}
      {:error, error} -> {:error, error}
    end
  end

  defp ensure_target_limit(count) when is_integer(count) and count <= @script_target_limit, do: :ok
  defp ensure_target_limit(_count), do: {:error, :too_many_targets}

  defp reload_authorized_target_devices(session, target_ids) do
    with true <- Authorization.can_target_devices?(session, target_ids),
         devices <-
           Devices.list_devices(
             authorized_device_ids: target_ids,
             limit: @script_target_limit,
             select: [:id]
           ),
         true <- length(devices) == length(Enum.uniq(target_ids)) do
      {:ok, devices}
    else
      _ -> {:error, :unauthorized}
    end
  end

  @doc """
  Queues a test of a validated version for every authorized target.

  Returns the running test or an error. Run, commands and client actions commit
  together. Duplicate targets count once toward the target limit.
  """
  def queue_test_run(session, %ScriptDraft{} = draft, %ScriptVersion{} = version, devices)
      when is_list(devices), do: queue_run(session, draft, version, devices, :test)

  @doc "Queues an installation with the same atomicity and limits as `queue_test_run/4`."
  def queue_deployment(session, %ScriptDraft{} = draft, %ScriptVersion{} = version, devices)
      when is_list(devices), do: queue_run(session, draft, version, devices, :deploy)

  defp queue_run(session, draft, version, targets, kind) do
    with :ok <- check_capability(session, kind),
         {:ok, actor_id} <- Authorization.actor_id(session),
         ids <- targets |> Enum.map(&device_id/1) |> Enum.uniq(),
         :ok <- ensure_target_limit(length(ids)),
         {:ok, devices} <- reload_authorized_target_devices(session, ids),
         {:ok, version} <- reload_script_version(version),
         :ok <- require_validated_version(version),
         :ok <- ensure_downloadable_payload(draft.name, version.rendered_content),
         attrs = %{script_draft_id: draft.id, script_version_id: version.id, target_device_ids: ids},
         {:ok, run} <- run_transaction(fn -> persist_run(kind, attrs, draft, version, devices) end) do
      Audit.emit(if(kind == :test, do: :test_queued, else: :deployment_queued), actor_id, attrs)
      broadcast_script(draft.id)
      {:ok, run}
    end
  end

  # Ash defers resource notifications until the outer transaction commits.
  defp run_transaction(fun) do
    Ash.transact(ScriptClientAction, fn ->
      case fun.() do
        {:ok, value} -> value
        error -> error
      end
    end)
  end

  defp persist_run(kind, attrs, draft, version, devices) do
    attrs = Map.merge(attrs, %{status: :running, started_at: DateTime.utc_now(), command_payload: %{}, notes: %{}})
    type = if kind == :test, do: "run_script", else: "install_script"

    with {:ok, run} <- create_run(kind, attrs),
         payload = script_command_payload(type, draft.name, run.id, version.rendered_content),
         {:ok, run} <- update_run(run, %{command_payload: payload}) do
      Enum.each(devices, fn device ->
        action =
          Map.merge(run_ref(run), %{
            device_id: device.id,
            kind: kind,
            status: :queued,
            payload_ref: run.id,
            payload: payload["payload"]
          })

        with {:ok, _} <- Devices.queue_command(device, payload),
             {:ok, _} <- Domain.create_script_client_action(action) do
          :ok
        else
          {:error, reason} -> Repo.rollback(reason)
        end
      end)

      {:ok, run}
    end
  end

  defp create_run(:test, attrs), do: Domain.create_script_test_run(attrs)
  defp create_run(:deploy, attrs), do: Domain.create_script_deployment_run(attrs)
  defp update_run(%ScriptTestRun{} = run, attrs), do: Domain.update_script_test_run(run, attrs)
  defp update_run(%ScriptDeploymentRun{} = run, attrs), do: Domain.update_script_deployment_run(run, attrs)
  defp run_ref(%ScriptTestRun{id: id}), do: %{script_test_run_id: id}
  defp run_ref(%ScriptDeploymentRun{id: id}), do: %{script_deployment_run_id: id}

  @doc "Applies operator results to an active test. A closed run is returned unchanged."
  def ingest_test_results(session, %ScriptTestRun{} = run, results) when is_list(results) do
    with :ok <- check_capability(session, :test),
         {:ok, actor_id} <- Authorization.actor_id(session) do
      ingest_operator_results(ScriptTestRun, run.id, results, actor_id)
    end
  end

  @doc "Applies operator results to an active deployment, allowing partial success."
  def ingest_deployment_results(session, %ScriptDeploymentRun{} = run, results) when is_list(results) do
    with :ok <- check_capability(session, :deploy),
         {:ok, actor_id} <- Authorization.actor_id(session) do
      ingest_operator_results(ScriptDeploymentRun, run.id, results, actor_id)
    end
  end

  # Serialize result aggregation with cancellation and other devices finishing the same run.
  defp locked_run(resource, id) do
    resource
    |> Ash.Query.filter(id == ^id)
    |> Ash.Query.lock(:for_update)
    |> Ash.read_one!(domain: Domain)
  end

  defp ingest_operator_results(resource, id, results, actor_id) do
    with {:ok, {run, notify}} <- run_transaction(fn -> apply_results(resource, id, results, :operator, actor_id) end) do
      if notify, do: notify.()
      {:ok, run}
    end
  end

  defp apply_results(resource, id, results, actor_type, actor_id) do
    case locked_run(resource, id) do
      nil ->
        ingest_result_error(actor_type)

      %{status: :running} = run ->
        with {:ok, updated} <- record_results(run, results) do
          notify = fn ->
            audit_results(updated, results, actor_type, actor_id)
            broadcast_script(updated.script_draft_id)
          end

          {:ok, {updated, notify}}
        end

      closed ->
        {:ok, {closed, nil}}
    end
  end

  defp record_results(run, results) do
    ids = Enum.map(results, &(&1["device_id"] || &1[:device_id]))
    unless Enum.all?(ids, &(&1 in run.target_device_ids)), do: Repo.rollback(:unknown_target)

    actions =
      run
      |> run_actions()
      |> Ash.Query.filter(device_id in ^ids)
      |> Ash.Query.select([:id, :device_id])
      |> Ash.read!(domain: Domain)
      |> Map.new(&{&1.device_id, &1})

    Enum.each(results, fn result ->
      device_id = result["device_id"] || result[:device_id]
      action = Map.get(actions, device_id) || Repo.rollback(:unknown_target)

      attrs =
        timestamp_client_result(%{
          status: result_status(result),
          command_ref: result["command_id"] || result[:command_id],
          result_payload: result
        })

      case Domain.update_script_client_action(action, attrs) do
        {:ok, _} -> :ok
        {:error, reason} -> Repo.rollback(reason)
      end
    end)

    update_run(run, run_update_attrs(run_status(run)))
  end

  defp audit_results(run, results, actor_type, actor_id) do
    {client_event, complete_event} =
      case run do
        %ScriptTestRun{} -> {:test_client_result, :test_completed}
        %ScriptDeploymentRun{} -> {:deployment_client_result, :deployment_completed}
      end

    Enum.each(results, fn result ->
      attrs =
        Map.merge(run_ref(run), %{device_id: result["device_id"] || result[:device_id], status: result_status(result)})

      emit_result_audit(actor_type, client_event, actor_id, attrs)
    end)

    if run.status != :running do
      emit_result_audit(actor_type, complete_event, actor_id, Map.put(run_ref(run), :status, run.status))
    end
  end

  @doc "Withdraws unclaimed test commands and closes unfinished actions."
  def cancel_test_run(session, %ScriptTestRun{} = run), do: cancel_run(session, run, :test, :test_cancelled)

  @doc "Withdraws unclaimed installs. An already claimed installation can still complete on the device."
  def cancel_deployment_run(session, %ScriptDeploymentRun{} = run),
    do: cancel_run(session, run, :deploy, :deployment_cancelled)

  defp cancel_run(session, run, kind, event) do
    with :ok <- check_capability(session, kind),
         {:ok, actor_id} <- Authorization.actor_id(session),
         {:ok, %{} = cancelled} <- run_transaction(fn -> withdraw_run(session, run) end) do
      audit_result({:ok, cancelled}, event, run_ref(run), actor_id)
      broadcast_script(cancelled.script_draft_id)
      {:ok, cancelled}
    else
      {:ok, reason} when reason in [:not_running, :unauthorized] -> {:error, reason}
      error -> error
    end
  end

  defp withdraw_run(session, run) do
    with %{status: status} = current when status in [:pending, :running] <- locked_run(run.__struct__, run.id),
         true <- Authorization.can_target_devices?(session, current.target_device_ids) do
      Devices.withdraw_script_commands(current.id, current.target_device_ids)

      current
      |> run_actions()
      |> Ash.Query.filter(status in [:queued, :delivered])
      |> Ash.Query.select([:id])
      |> Ash.read!(domain: Domain)
      |> Enum.each(fn action ->
        case Domain.update_script_client_action(action, %{status: :failed, failed_at: DateTime.utc_now()}) do
          {:ok, _} -> :ok
          {:error, reason} -> Repo.rollback(reason)
        end
      end)

      update_run(current, run_update_attrs(:failed))
    else
      false -> {:ok, :unauthorized}
      _ -> {:ok, :not_running}
    end
  end

  def archive_draft(session, %ScriptDraft{} = draft) do
    with true <- Authorization.can_archive?(session),
         {:ok, actor_id} <- Authorization.actor_id(session) do
      result = Domain.update_script_draft(draft, %{status: :archived})
      audit_result(result, :draft_archived, %{draft_id: draft.id}, actor_id)
      result
    else
      false -> {:error, :unauthorized}
      {:error, reason} -> {:error, reason}
    end
  end

  defp script_command_payload(type, name, payload_ref, rendered) do
    %{
      "type" => type,
      "payload_ref" => payload_ref,
      "workbench" => true,
      "defer_payload" => byte_size(rendered) > @inline_script_payload_limit,
      "payload" => %{
        "content_type" => "text/x-stary",
        "name" => name,
        "data" => rendered
      }
    }
  end

  defp draft_version(%ScriptDraft{front_matter: front_matter}) do
    case Map.get(front_matter, "version") do
      version when is_binary(version) ->
        version = String.trim(version)
        if version == "", do: {:error, "front matter version is required"}, else: {:ok, version}

      _ ->
        {:error, "front matter version is required"}
    end
  end

  defp reload_script_version(%ScriptVersion{id: id}) do
    {:ok, Domain.get_script_version!(id)}
  end

  defp require_validated_version(%ScriptVersion{status: :validated}), do: :ok
  defp require_validated_version(_), do: {:error, :unvalidated_version}

  # Measures the JSON body served by the command-payload endpoint, including
  # escaping overhead, so oversized scripts fail here instead of on every device.
  # Returns :ok within @device_payload_limit, otherwise {:error, :payload_too_large}.
  defp ensure_downloadable_payload(name, rendered) do
    payload = script_command_payload("install_script", name, "", rendered)["payload"]

    if byte_size(Jason.encode!(payload)) <= @device_payload_limit,
      do: :ok,
      else: {:error, :payload_too_large}
  end

  defp run_update_attrs(:running), do: %{status: :running, completed_at: nil}
  defp run_update_attrs(status), do: %{status: status, completed_at: DateTime.utc_now()}

  defp run_status(%ScriptTestRun{} = run) do
    statuses = run_statuses(run)

    cond do
      Enum.any?(statuses, &pending_status?/1) -> :running
      Enum.all?(statuses, &(&1 == :acknowledged)) -> :passed
      true -> :failed
    end
  end

  defp run_status(%ScriptDeploymentRun{} = run) do
    statuses = run_statuses(run)

    cond do
      Enum.any?(statuses, &pending_status?/1) -> :running
      Enum.all?(statuses, &(&1 == :acknowledged)) -> :deployed
      Enum.any?(statuses, &(&1 == :acknowledged)) -> :partial
      true -> :failed
    end
  end

  defp pending_status?(status), do: status in [:queued, :delivered]

  defp run_actions(%ScriptTestRun{id: id}), do: Ash.Query.filter(ScriptClientAction, script_test_run_id == ^id)

  defp run_actions(%ScriptDeploymentRun{id: id}),
    do: Ash.Query.filter(ScriptClientAction, script_deployment_run_id == ^id)

  defp run_statuses(run) do
    actions =
      run
      |> run_actions()
      |> Ash.Query.select([:device_id, :status])
      |> Ash.read!(domain: Domain)
      |> Map.new(&{&1.device_id, &1.status})

    Enum.map(run.target_device_ids, &Map.get(actions, &1, :queued))
  end

  defp device_id(%Device{id: id}), do: id
  defp device_id(%{id: id}), do: id
  defp device_id(id) when is_binary(id), do: id

  defp timestamp_client_result(%{status: :acknowledged} = attrs) do
    Map.put(attrs, :acknowledged_at, DateTime.utc_now())
  end

  defp timestamp_client_result(%{status: :failed} = attrs) do
    Map.put(attrs, :failed_at, DateTime.utc_now())
  end

  defp result_status(result) do
    case Map.get(result, "status") || Map.get(result, :status) do
      "OK" -> :acknowledged
      :OK -> :acknowledged
      _ -> :failed
    end
  end

  defp emit_result_audit(:operator, action, actor_id, attrs), do: Audit.emit(action, actor_id, attrs)
  defp emit_result_audit(:device, action, device_id, attrs), do: Audit.emit_device(action, device_id, attrs)

  defp ingest_result_error(:operator), do: {:error, :unauthorized}
  defp ingest_result_error(:device), do: {:error, :not_running}

  defp audit_result({:ok, value}, action, attrs, actor_id) do
    Audit.emit(action, actor_id, Map.put(attrs, :resource_id, Map.get(value, :id)))
  end

  defp audit_result(_, _action, _attrs, _actor_id), do: :ok

  defp broadcast_script(draft_id) do
    Phoenix.PubSub.broadcast(Nixstasis.PubSub, "scripts:#{draft_id}", {:script_runs_changed, draft_id})
  end
end
