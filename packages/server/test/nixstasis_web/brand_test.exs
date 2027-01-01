defmodule NixstasisWeb.BrandTest do
  use NixstasisWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  alias Nixstasis.Notifications.Email

  @example Path.expand("../../../../examples/brand", __DIR__)
  @project_link "footer a[href='https://github.com/RobertDeRose/nixstasis']"

  defp use_brand(_context) do
    original = Application.get_env(:nixstasis, :brand)
    on_exit(fn -> Application.put_env(:nixstasis, :brand, original) end)
    Application.put_env(:nixstasis, :brand, name: "Smith & Co", tagline: nil, dir: @example)
  end

  describe "with a custom brand" do
    setup :use_brand

    test "replaces every Nixstasis name except the attribution", %{conn: conn} do
      document = conn |> get("/settings") |> html_response(200) |> LazyHTML.from_document()

      assert document |> LazyHTML.query("title") |> LazyHTML.text() =~ ~r/Settings\s*· Smith & Co/
      assert document |> LazyHTML.query("body") |> LazyHTML.text() |> String.split("Nixstasis") |> length() == 2
      assert document |> LazyHTML.query(@project_link) |> LazyHTML.text() == "Nixstasis"
    end

    test "names the default palette after the brand and keeps the others", %{conn: conn} do
      {:ok, view, _html} = live(conn, "/settings")

      assert has_element?(view, "#palette-select option[value='coherent-current'][selected]", "Smith & Co")
      assert has_element?(view, "#palette-select option[value='high-contrast']", "High Contrast")
    end

    test "serves the brand folder and revalidates it", %{conn: conn} do
      for file <- ~w(logo.svg favicon.png theme.css) do
        conn = get(conn, "/brand/#{file}")
        assert response(conn, 200) == File.read!(Path.join(@example, file))
        assert get_resp_header(conn, "cache-control") == ["no-cache"]
      end
    end

    @tag :tmp_dir
    test "serves a changed file even if its size and time stay the same", %{conn: conn, tmp_dir: tmp_dir} do
      Application.put_env(:nixstasis, :brand, dir: tmp_dir)
      theme = Path.join(tmp_dir, "theme.css")

      load = fn color, etag ->
        File.write!(theme, color)
        File.touch!(theme, 0)
        conn |> put_req_header("if-none-match", etag) |> get("/brand/theme.css")
      end

      first = load.("#112233", "")
      assert response(first, 200) == "#112233"
      [etag] = get_resp_header(first, "etag")

      assert response(load.("#112233", etag), 304)
      assert response(load.("#445566", etag), 200) == "#445566"
    end

    test "sends alert email under the brand name" do
      :ok = Email.send_alert_email("", %{})
      {:ok, _} = Email.send_alert_email("ops@example.com", %{type: :offline, message: "Device offline"})

      assert_received {:email, %{from: {"Smith & Co", address}}}
      refute address =~ "nixstasis"
    end
  end

  test "keeps the Nixstasis brand, tagline and attribution by default", %{conn: conn} do
    {:ok, view, html} = live(conn, "/")

    assert html =~ "Atomic Coherence"
    assert has_element?(view, @project_link, "Nixstasis")
    assert conn |> get("/brand/logo.svg") |> response(200) =~ "<svg"
  end
end
