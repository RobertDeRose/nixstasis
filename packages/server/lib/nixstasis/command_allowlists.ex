defmodule Nixstasis.CommandAllowlists do
  @moduledoc """
  Saves command entries and queues versioned policies for individual devices.
  """

  alias Nixstasis.CommandAllowlists.Audit
  alias Nixstasis.CommandAllowlists.DevicePolicyAssignment
  alias Nixstasis.CommandAllowlists.CommandEntryCategory
  alias Nixstasis.Devices
  alias Nixstasis.Domain
  alias Nixstasis.Repo

  require Ash.Query

  @doc "Stores a policy result in the command transaction and returns the audit to run after commit."
  def ingest_command_result(assignment_id, result) do
    {status, failure_reason} = delivery_status(result)

    attrs = %{
      assignment_id: assignment_id,
      pending_command_id: result["command_id"] || result[:command_id],
      status: status,
      command_ref: "apply_command_policy",
      client_payload: result,
      failure_reason: failure_reason
    }

    with {:ok, assignment} <- Domain.get_command_policy_assignment(assignment_id),
         {:ok, _} <- Domain.create_command_policy_delivery_result(attrs),
         {:ok, updated} <- update_assignment_status(assignment, status) do
      {:ok,
       fn ->
         event = if updated.status == :acknowledged, do: :assignment_acknowledged, else: :assignment_failed
         Audit.emit(event, %{assignment_id: updated.id, device_id: updated.device_id})
         Audit.emit(:assignment_delivery_result, %{assignment_id: updated.id, status: status})
       end}
    end
  end

  defp update_assignment_status(assignment, status) do
    attrs =
      if status == :acknowledged do
        %{status: :acknowledged, acknowledged_at: DateTime.utc_now(), failed_at: nil}
      else
        %{status: :failed, failed_at: DateTime.utc_now(), acknowledged_at: nil}
      end

    assignment
    |> Ash.Changeset.for_update(:update, attrs)
    |> Ash.update(domain: Domain)
  end

  defp delivery_status(result) do
    case Map.get(result, "status") || Map.get(result, :status) do
      value when value in ["OK", :OK] -> {:acknowledged, nil}
      _ -> failed_delivery_status(Map.get(result, "error") || Map.get(result, :error))
    end
  end

  defp failed_delivery_status(error) when is_binary(error) do
    # Clients report policy failure categories through stable error messages.
    cond do
      String.contains?(error, "unsupported command") ->
        {:unsupported, error}

      String.contains?(error, "conflicts with existing policy") ->
        {:conflict, error}

      String.contains?(error, "stale") or String.contains?(error, "lower revision") or
          String.contains?(error, "older than current revision") ->
        {:stale, error}

      String.contains?(error, "persist") ->
        {:persistence_failed, error}

      true ->
        {:failed, error}
    end
  end

  defp failed_delivery_status(_error), do: {:failed, nil}

  @doc """
  Saves an entry and replaces its category links in one transaction.

  The callback returns the entry or a validation error from the caller's form.
  """
  def save_entry(save, category_ids) do
    Repo.transact(fn ->
      with {:ok, entry} <- save.(),
           :ok <- replace_categories(entry.id, category_ids) do
        {:ok, entry}
      end
    end)
  end

  @doc "Loads the category links for a single entry."
  def entry_categories(entry_id) do
    CommandEntryCategory
    |> Ash.Query.filter(command_entry_id == ^entry_id)
    |> Ash.read!(domain: Domain)
  end

  defp replace_categories(entry_id, category_ids) do
    existing = entry_categories(entry_id)
    existing_ids = MapSet.new(Enum.map(existing, & &1.category_id))
    wanted_ids = MapSet.new(Enum.filter(category_ids, &is_binary/1))

    removals = Enum.filter(existing, &(not MapSet.member?(wanted_ids, &1.category_id)))
    additions = MapSet.difference(wanted_ids, existing_ids) |> Enum.to_list()

    with :ok <- remove_categories(removals) do
      add_categories(entry_id, additions)
    end
  end

  defp remove_categories(removals) do
    Enum.reduce_while(removals, :ok, fn join, :ok ->
      case Domain.destroy_command_allowlist_entry_category(join) do
        :ok -> {:cont, :ok}
        _ -> {:halt, {:error, :destroy_failed}}
      end
    end)
  end

  defp add_categories(entry_id, additions) do
    Enum.reduce_while(additions, :ok, fn category_id, :ok ->
      case Domain.create_command_allowlist_entry_category(%{
             command_entry_id: entry_id,
             category_id: category_id
           }) do
        {:ok, _} -> {:cont, :ok}
        _ -> {:halt, {:error, :create_failed}}
      end
    end)
  end

  @doc "Queues the previewed revision, source rows and command atomically for one device."
  def queue_assignment(device_id, form, preview) do
    resolution = catalog_resolution_snapshot(preview, device_id)

    snapshot = %{
      entries: form["entry_ids"],
      categories: form["category_ids"],
      catalog_commands: Enum.map(resolution, fn {_name, value} -> value.catalog_command_id end),
      catalog_categories: form["catalog_category_ids"],
      catalog_version: preview.catalog.catalog_version,
      catalog_resolution: resolution
    }

    commands = Map.merge(preview.commands, Map.get(preview.catalog_commands, device_id, %{}))

    queue_revision(device_id, commands, snapshot, :assignment_queued, fn assignment ->
      create_assignment_sources(assignment, form, snapshot, device_id)
    end)
  end

  @doc "Queues a new empty policy revision for one device."
  def queue_revoke_all(device_id) do
    queue_revision(device_id, %{}, %{entries: [], categories: []}, :assignment_revoked, fn _ -> :ok end)
  end

  defp queue_revision(device_id, commands, snapshot, event, save_sources) do
    queue_policy(device_id, fn ->
      revision = next_revision(device_id)

      attrs = %{
        device_id: device_id,
        revision: revision,
        version: "policy-#{revision}",
        status: :queued,
        resolved_policy: %{"commands" => commands},
        source_snapshot: snapshot,
        queued_at: DateTime.utc_now() |> DateTime.truncate(:second)
      }

      with {:ok, assignment} <- Domain.create_command_policy_assignment(attrs),
           :ok <- save_sources.(assignment) do
        {:ok, assignment}
      end
    end)
    |> case do
      {:ok, assignment, _command} ->
        Audit.emit(event, %{assignment_id: assignment.id, device_id: device_id})
        {:ok, assignment}

      error ->
        error
    end
  end

  defp create_assignment_sources(assignment, form, snapshot, device_id) do
    entry_sources = Enum.map(form["entry_ids"], &{:command_entry, &1})
    category_sources = Enum.map(form["category_ids"], &{:category, &1})
    catalog_command_sources = Enum.map(form["catalog_command_ids"], &{:catalog_command, &1})
    catalog_category_sources = Enum.map(form["catalog_category_ids"], &{:catalog_category, &1})

    Enum.reduce_while(
      entry_sources ++ category_sources ++ catalog_command_sources ++ catalog_category_sources,
      :ok,
      fn {kind, source_id}, :ok ->
        case Domain.create_command_policy_assignment_source(%{
               assignment_id: assignment.id,
               source_kind: Atom.to_string(kind),
               source_id: source_id,
               source_version: 1,
               source_snapshot: source_snapshot(kind, source_id, snapshot, device_id)
             }) do
          {:ok, _} -> {:cont, :ok}
          _ -> {:halt, {:error, :source_failed}}
        end
      end
    )
  end

  defp source_snapshot(kind, source_id, snapshot, device_id) when kind in [:catalog_command, :catalog_category] do
    snapshot = %{
      catalog_version: snapshot.catalog_version,
      device_id: device_id,
      resolved_commands: snapshot.catalog_resolution
    }

    case kind do
      :catalog_command -> Map.put(snapshot, :catalog_command_id, source_id)
      :catalog_category -> Map.put(snapshot, :catalog_category_id, source_id)
    end
  end

  defp source_snapshot(_kind, _source_id, _preview, _device_id), do: %{}

  defp catalog_resolution_snapshot(preview, device_id) do
    preview.catalog.devices
    |> Map.get(device_id, %{commands: %{}})
    |> Map.get(:commands)
    |> Enum.filter(fn {_name, result} -> result.status == :command_path_resolved end)
    |> Map.new(fn {name, result} ->
      {name,
       %{
         status: Atom.to_string(result.status),
         catalog_command_id: result.catalog_command_id,
         os_family: result.os_family,
         package_manager: result.package_manager,
         package_name: result.package_name,
         command_path: result.command_path
       }}
    end)
  end

  @doc """
  Resends the current assignment, leaving a newer queued policy intact on a stale retry.

  The device and assignment IDs come from the operator's scoped selection. Reload the
  payload under the same lock used to issue revisions.
  """
  def retry_assignment(device_id, assignment_id) do
    with {:ok, _assignment, command} <-
           queue_policy(device_id, fn ->
             case latest_assignment(device_id, [:id, :device_id, :revision, :version, :resolved_policy]) do
               %{id: ^assignment_id} = assignment -> {:ok, assignment}
               _ -> {:error, :stale_assignment}
             end
           end) do
      {:ok, command}
    end
  end

  defp queue_policy(device_id, select_assignment) do
    Repo.transact(fn ->
      Devices.lock_policy_device(device_id)

      with {:ok, assignment} <- select_assignment.() do
        {command, notifications} = Devices.replace_command_policy(assignment)
        {:ok, {assignment, command, notifications}}
      end
    end)
    |> case do
      {:ok, {assignment, command, notifications}} ->
        Ash.Notifier.notify(notifications)
        {:ok, assignment, command}

      error ->
        error
    end
  end

  defp latest_assignment(device_id, fields) do
    DevicePolicyAssignment
    |> Ash.Query.filter(device_id == ^device_id)
    |> Ash.Query.sort(revision: :desc)
    |> Ash.Query.limit(1)
    |> Ash.Query.select(fields)
    |> Ash.read_one!(domain: Domain)
  end

  defp next_revision(device_id) do
    case latest_assignment(device_id, [:revision]) do
      nil -> 1
      assignment -> assignment.revision + 1
    end
  end
end
