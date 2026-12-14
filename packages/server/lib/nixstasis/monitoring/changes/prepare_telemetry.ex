defmodule Nixstasis.Monitoring.Changes.PrepareTelemetry do
  @moduledoc "Applies the heartbeat storage rules to direct telemetry creates and updates."

  use Ash.Resource.Change

  alias Nixstasis.Monitoring.TelemetryLimits

  @impl true
  def change(changeset, _opts, _context) do
    payload = Ash.Changeset.get_attribute(changeset, :payload)

    case TelemetryLimits.prepare(payload) do
      {:ok, normalized} -> Ash.Changeset.change_attribute(changeset, :payload, normalized)
      {:error, message} -> Ash.Changeset.add_error(changeset, field: :payload, message: message)
    end
  end
end
