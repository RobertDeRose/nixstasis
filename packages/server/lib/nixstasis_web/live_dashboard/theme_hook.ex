defmodule NixstasisWeb.LiveDashboard.ThemeHook do
  @moduledoc false

  import Phoenix.Component

  alias Phoenix.LiveDashboard.PageBuilder

  @shared_css Path.expand("../../../../shared/e2e_log_viewer/viewer.css", __DIR__)
  @dashboard_css Path.expand("../../../assets/css/dashboard.css", __DIR__)
  @external_resource @shared_css
  @external_resource @dashboard_css
  @styles File.read!(@shared_css) <> "\n" <> File.read!(@dashboard_css)

  def on_mount(:default, _params, _session, socket) do
    socket =
      socket
      |> PageBuilder.register_after_opening_head_tag(&after_opening_head_tag/1)
      |> PageBuilder.register_before_closing_head_tag(&before_closing_head_tag/1)

    {:cont, socket}
  end

  # LiveDashboard reads its custom hooks synchronously during startup.
  defp after_opening_head_tag(assigns) do
    assigns =
      assign(assigns, :src, Phoenix.VerifiedRoutes.static_path(NixstasisWeb.Endpoint, "/assets/js/dashboard.js"))

    ~H"""
    <script nonce={@csp_nonces[:script]} src={@src}>
    </script>
    """
  end

  defp before_closing_head_tag(assigns) do
    assigns = assign(assigns, :styles, @styles)

    ~H"""
    <style nonce={@csp_nonces[:style]}>
      <%= Phoenix.HTML.raw(@styles) %>
    </style>
    """
  end
end
