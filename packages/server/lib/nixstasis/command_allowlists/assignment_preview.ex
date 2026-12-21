defmodule Nixstasis.CommandAllowlists.AssignmentPreview do
  @moduledoc "Resolves a scoped selection into the exact policies and sources presented for confirmation."

  alias Nixstasis.CommandAllowlists.PolicyResolver
  alias Nixstasis.CommandCatalog.Resolver
  alias Nixstasis.Domain

  @doc "Checks combined selection limits before loading manual commands and per-device catalog paths."
  def build(attrs) do
    with {:ok, bounds} <- Domain.preflight_command_policy(attrs),
         {:ok, device_ids} <- Resolver.normalize_device_ids(attrs["device_ids"]),
         {:ok, manual} <- PolicyResolver.preview_from_bounds(bounds.manual, %{}),
         {:ok, catalog} <- Resolver.preview_from_bounds(bounds.catalog, device_ids),
         :ok <- check_selection(device_ids, bounds, manual, catalog) do
      selection = %{
        "device_ids" => device_ids,
        "entry_ids" => Enum.sort(bounds.manual.active_entry_ids),
        "category_ids" => Enum.sort(bounds.manual.valid_category_ids),
        "catalog_command_ids" => Enum.sort(bounds.catalog.direct_command_ids),
        "catalog_category_ids" => Enum.sort(bounds.catalog.valid_category_ids)
      }

      {:ok, resolve(selection, manual, catalog)}
    end
  end

  defp resolve(selection, manual, catalog) do
    rows =
      for {id, device} <- catalog.devices, {name, result} <- device.commands do
        %{device_id: id, name: name, result: check_path(result, Map.get(manual.commands, name))}
      end

    {resolved, blockers} = Enum.split_with(rows, &(&1.result.status == :command_path_resolved))
    resolutions = Enum.group_by(resolved, & &1.device_id, &resolved_entry/1)

    assignments =
      Map.new(selection["device_ids"], fn id ->
        resolution = Map.new(Map.get(resolutions, id, []))
        paths = Map.new(resolution, fn {name, result} -> {name, result.command_path} end)

        snapshot = %{
          entries: selection["entry_ids"],
          categories: selection["category_ids"],
          catalog_commands: Enum.map(resolution, fn {_name, result} -> result.catalog_command_id end),
          catalog_categories: selection["catalog_category_ids"],
          catalog_version: catalog.catalog_version,
          catalog_resolution: resolution
        }

        {id, %{commands: Map.merge(manual.commands, paths), snapshot: snapshot}}
      end)

    %{
      selection: selection,
      entry_versions: manual.entry_versions,
      catalog_versions: catalog.command_versions,
      commands: manual.commands,
      conflicts: manual.conflicts,
      manual_sources: Map.new(manual.provenance, fn {name, sources} -> {name, MapSet.new(sources)} end),
      catalog_rows: rows,
      catalog_blockers: blockers,
      assignments: assignments
    }
  end

  @doc "Compares a ready selection with the targets, sources and paths previously shown."
  def unchanged?(previous, current) do
    ready?(previous) and previous.selection == current.selection and
      previous.manual_sources == current.manual_sources and previous.catalog_versions == current.catalog_versions and
      previous.assignments == current.assignments
  end

  @doc "Returns whether every selected device can receive the complete policy."
  def ready?(preview), do: preview.conflicts == [] and preview.catalog_blockers == []

  defp check_selection(ids, bounds, manual, catalog) do
    cond do
      ids == [] or length(ids) != map_size(catalog.devices) ->
        {:error, :invalid_device_selection}

      map_size(manual.entry_versions) != length(bounds.manual.active_entry_ids) ->
        missing = bounds.manual.active_entry_ids -- Map.keys(manual.entry_versions)
        {:error, {:invalid_manual_source, %{entry_ids: missing, category_ids: []}}}

      MapSet.new(bounds.catalog.command_ids) != MapSet.new(catalog.selected_catalog_command_ids) ->
        {:error, {:invalid_catalog_source, bounds.catalog.command_ids}}

      true ->
        :ok
    end
  end

  defp check_path(%{status: :command_path_resolved, command_path: path} = result, manual)
       when manual not in [nil, path] do
    result |> Map.put(:status, :conflict) |> Map.put(:manual_path, manual)
  end

  defp check_path(result, _manual), do: result

  defp resolved_entry(%{name: name, result: result}) do
    fields = Map.take(result, [:catalog_command_id, :os_family, :package_manager, :package_name, :command_path])
    {name, Map.put(fields, :status, Atom.to_string(result.status))}
  end
end
