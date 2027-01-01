defmodule Nixstasis.Brand do
  @moduledoc """
  The name, tagline and files a deployment shows in place of the Nixstasis brand.

  `config/runtime.exs` stores the result of `from_env!/0` under `:brand`. The
  endpoint serves the files in `dir/0` unchanged at `/brand`, and Caddy uses the
  same folder for the sign-in page.
  """

  alias Nixstasis.Deployment

  @default_name "Nixstasis"
  @default_tagline "Atomic Coherence"
  @files ~w(logo.svg favicon.png theme.css)

  @doc """
  Reads the brand from `NIXSTASIS_BRAND_NAME`, `NIXSTASIS_BRAND_TAGLINE` and
  `NIXSTASIS_BRAND_DIR`, treating blank values as unset.

  Raises when a required file is missing or unreadable, so that a branded
  deployment never runs without its logo, icon or colors.
  """
  def from_env! do
    [
      name: env("NIXSTASIS_BRAND_NAME"),
      tagline: env("NIXSTASIS_BRAND_TAGLINE"),
      dir: "NIXSTASIS_BRAND_DIR" |> env() |> validate_dir!()
    ]
  end

  @doc "Returns the product name shown to operators."
  def name, do: get(:name) || @default_name

  @doc "Returns the line shown under the name, or nil. A custom name has no tagline unless one is set."
  def tagline, do: get(:tagline) || if(get(:name), do: nil, else: @default_tagline)

  @doc "Returns whether the deployment supplies its own logo, icon and theme."
  def custom_files?, do: get(:dir) != nil

  @doc "Returns the folder that holds the logo, icon and theme."
  def dir, do: get(:dir) || Application.app_dir(:nixstasis, "priv/brand")

  @doc """
  Returns the ETag of a brand file from its contents. `Plug.Static` uses the
  size and time by default, which copies and archives can keep in a new brand.
  """
  def etag(path), do: ~s("#{:sha256 |> :crypto.hash(File.read!(path)) |> Base.encode16(case: :lower)}")

  defp get(key), do: :nixstasis |> Application.get_env(:brand, []) |> Keyword.get(key)

  defp env(variable) do
    case variable |> Deployment.optional_env("") |> String.trim() do
      "" -> nil
      value -> value
    end
  end

  defp validate_dir!(nil), do: nil

  defp validate_dir!(dir) do
    case Enum.reject(@files, &readable?(Path.join(dir, &1))) do
      [] ->
        dir

      files ->
        raise ArgumentError, "NIXSTASIS_BRAND_DIR (#{dir}) has missing or unreadable files: #{Enum.join(files, ", ")}"
    end
  end

  # Opening a named pipe would wait for a writer.
  defp readable?(path), do: File.regular?(path) and match?({:ok, _}, File.open(path, fn _file -> :ok end))
end
