defmodule Nixstasis.BrandTest do
  use ExUnit.Case, async: false

  alias Nixstasis.Brand

  @variables ~w(NIXSTASIS_BRAND_NAME NIXSTASIS_BRAND_TAGLINE NIXSTASIS_BRAND_DIR)
  @example Path.expand("../../../../examples/brand", __DIR__)

  setup do
    saved = {Application.get_env(:nixstasis, :brand), Map.new(@variables, &{&1, System.get_env(&1)})}
    Enum.each(@variables, &System.delete_env/1)

    on_exit(fn ->
      {brand, variables} = saved
      Application.put_env(:nixstasis, :brand, brand)

      Enum.each(variables, fn {name, value} ->
        if value, do: System.put_env(name, value), else: System.delete_env(name)
      end)
    end)
  end

  defp load(variables) do
    System.put_env(variables)
    Application.put_env(:nixstasis, :brand, Brand.from_env!())
  end

  test "uses the Nixstasis brand by default, treating blank values as unset" do
    load(%{"NIXSTASIS_BRAND_NAME" => " ", "NIXSTASIS_BRAND_TAGLINE" => "", "NIXSTASIS_BRAND_DIR" => ""})

    assert Brand.name() == "Nixstasis"
    assert Brand.tagline() == "Atomic Coherence"
    refute Brand.custom_files?()

    for file <- ~w(logo.svg favicon.png theme.css) do
      assert File.regular?(Path.join(Brand.dir(), file))
    end
  end

  test "drops the default tagline when a custom name has none" do
    load(%{"NIXSTASIS_BRAND_NAME" => "Acme Fleet"})

    assert Brand.name() == "Acme Fleet"
    assert Brand.tagline() == nil

    load(%{"NIXSTASIS_BRAND_TAGLINE" => "Every device, one view"})
    assert Brand.tagline() == "Every device, one view"
  end

  test "accepts the example folder" do
    load(%{"NIXSTASIS_BRAND_DIR" => @example})

    assert Brand.custom_files?()
    assert Brand.dir() == @example
  end

  @tag :tmp_dir
  test "names every file that is missing, unreadable or not a regular file", %{tmp_dir: tmp_dir} do
    File.write!(Path.join(tmp_dir, "logo.svg"), "<svg/>")
    unreadable = Path.join(tmp_dir, "favicon.png")
    File.write!(unreadable, "")
    File.chmod!(unreadable, 0o000)
    on_exit(fn -> File.chmod!(unreadable, 0o600) end)
    System.put_env("NIXSTASIS_BRAND_DIR", tmp_dir)

    error = assert_raise ArgumentError, fn -> Brand.from_env!() end
    assert error.message =~ "favicon.png, theme.css"
    refute error.message =~ "logo.svg"

    # Opening a named pipe would wait for a writer.
    pipe = Path.join(tmp_dir, "theme.css")
    {_, 0} = System.cmd("mkfifo", [pipe])
    on_exit(fn -> File.rm!(pipe) end)
    assert_raise ArgumentError, ~r/favicon\.png, theme\.css/, fn -> Brand.from_env!() end
  end
end
