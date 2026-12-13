defmodule Nixstasis.Scripts.Authorization do
  @moduledoc """
  Authorization helpers for script workbench actions.
  """

  alias NixstasisWeb.Permissions

  def actor_id(session), do: Permissions.actor_id(session)

  def can_view?(session), do: Permissions.can_view_scripts?(session)
  def can_manage?(session), do: Permissions.can_manage_scripts?(session)

  def can_create?(session), do: can_manage?(session)
  def can_edit?(session), do: can_manage?(session)
  def can_validate?(session), do: can_manage?(session)
  def can_test?(session), do: can_manage?(session)
  def can_deploy?(session), do: can_manage?(session)
  def can_archive?(session), do: can_manage?(session)

  @doc "Returns distinct canonical UUIDs only when every target is valid and in scope."
  def authorized_target_ids(session, [_ | _] = targets) when is_map(session) do
    ids = targets |> Enum.map(&canonical_id/1) |> Enum.uniq()
    scope = Permissions.authorized_device_ids(Permissions.device_permissions(session))

    if nil in ids or not in_scope?(scope, ids) do
      {:error, :unauthorized}
    else
      {:ok, ids}
    end
  end

  def authorized_target_ids(_session, _targets), do: {:error, :unauthorized}

  defp in_scope?(nil, _ids), do: true

  defp in_scope?(scope, ids) do
    allowed = MapSet.new(scope, &canonical_id/1)
    Enum.all?(ids, &MapSet.member?(allowed, &1))
  end

  defp canonical_id(%{id: id}), do: canonical_id(id)

  defp canonical_id(id) when byte_size(id) == 36 do
    case Ecto.UUID.cast(id) do
      {:ok, uuid} -> uuid
      :error -> nil
    end
  end

  defp canonical_id(_), do: nil
end
