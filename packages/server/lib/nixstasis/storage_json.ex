defmodule Nixstasis.StorageJSON do
  @moduledoc "Normalizes JSON strings for PostgreSQL text and JSONB columns."

  @doc """
  Replaces NUL in values with U+FFFD and escapes affected objects' keys without collisions.
  """
  def replace_nuls(value) when is_binary(value), do: String.replace(value, "\0", "�")
  def replace_nuls(values) when is_list(values), do: Enum.map(values, &replace_nuls/1)

  def replace_nuls(values) when is_map(values) do
    # Replacing NUL with U+FFFD in keys could silently combine distinct fields.
    escape_keys? = Enum.any?(values, fn {key, _} -> is_binary(key) and String.contains?(key, "\0") end)

    Map.new(values, fn {key, value} ->
      key = if escape_keys? and is_binary(key), do: escape_key(key), else: key
      {key, replace_nuls(value)}
    end)
  end

  def replace_nuls(value), do: value

  defp escape_key(key) do
    key |> String.replace("\\", "\\\\") |> String.replace("\0", "\\u0000")
  end
end
