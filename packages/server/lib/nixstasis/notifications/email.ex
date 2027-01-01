defmodule Nixstasis.Notifications.Email do
  @moduledoc """
  Sends alert notifications via email.
  """

  import Swoosh.Email

  alias Nixstasis.Brand
  alias Nixstasis.Deployment

  def send_alert_email(to, _alert) when to in [nil, ""], do: :ok

  def send_alert_email(to, alert) do
    new()
    |> to(to)
    |> from({Brand.name(), "alerts@#{Deployment.base_domain() || "localhost"}"})
    |> subject("Alert: #{alert.type} - #{alert.message}")
    |> html_body("<h1>Alert Triggered</h1><p>#{alert.message}</p>")
    |> Nixstasis.Mailer.deliver()
  end
end
