defmodule Nixstasis.ApplicationRestartTest do
  use ExUnit.Case, async: false

  alias Ecto.Adapters.SQL.Sandbox
  alias Nixstasis.Devices
  alias Nixstasis.Devices.RemoteAccess
  alias Nixstasis.Repo

  test "an application restart forgets session owners but preserves direct access" do
    # The leases must commit before the restart tears down the Repo and its sandbox.
    :ok = Sandbox.mode(Repo, :auto)
    on_exit(fn -> Sandbox.mode(Repo, :manual) end)
    {:ok, device} = Devices.create_device(%{mac_address: "02:00:00:99:00:AF", approval_status: :approved})

    on_exit(fn ->
      {:ok, _} = Devices.set_remote_access(device, false)
      :ok = Devices.delete_device(device)
    end)

    {:ok, _, direct} = Devices.open_remote_access_lease(device, owner: nil)
    {:ok, _, session} = Devices.open_remote_access_lease(device, owner: self())
    assert Devices.remote_access_lease_active?(session)

    :ok = Application.stop(:nixstasis)
    {:ok, _} = Application.ensure_all_started(:nixstasis)
    Nixstasis.DataCase.wait_for_lease_recovery()

    # The original owner is still alive, so only the lost binding can retire this session.
    assert RemoteAccess.get(session).revoked_at
    assert RemoteAccess.selected(device.id).id == direct

    {:ok, _, fresh} = Devices.open_remote_access_lease(device, owner: self())
    :ok = Devices.close_remote_access_leases_for(self())
    refute Devices.remote_access_lease_active?(fresh)
    assert Devices.remote_access_lease_active?(direct)
  end
end
