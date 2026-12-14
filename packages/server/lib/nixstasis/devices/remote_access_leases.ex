defmodule Nixstasis.Devices.RemoteAccessLeases do
  @moduledoc """
  Restores durable leases and owns expiry timers and session monitors.

  The database determines which lease applies. The process cache only tracks
  the work needed to retire expired leases and disconnect departed owners.
  """
  use GenServer

  alias Nixstasis.Devices
  alias Nixstasis.Devices.RemoteAccess
  alias Nixstasis.Provisioning

  @impl true
  def init(opts) do
    state = %{leases: %{}, device_refs: %{}, owners: Keyword.fetch!(opts, :owners)}
    {:ok, state, {:continue, :restore_remote_access_leases}}
  end

  def start_link(opts) do
    GenServer.start_link(__MODULE__, opts, name: __MODULE__)
  end

  @impl true
  def handle_continue(:restore_remote_access_leases, state) do
    {:noreply, restore_remote_access_leases(state)}
  end

  @impl true
  def handle_call({:open_remote_access_lease, device_id, owner, attrs}, _from, state) do
    case RemoteAccess.open(device_id, attrs) do
      {:ok, {updated, lease}} ->
        state = cache_remote_access_lease(state, lease, owner)
        Devices.broadcast_remote_access_change(updated)
        {:reply, {:ok, updated, lease.id}, state}

      {:error, _} = error ->
        {:reply, error, state}
    end
  end

  def handle_call({:close_remote_access_device, device_id}, _from, state) do
    case RemoteAccess.close_device(device_id) do
      {:ok, updated} ->
        refs = Map.get(state.device_refs, device_id, MapSet.new())
        state = Enum.reduce(refs, state, &drop_cached_remote_access_lease(&2, &1))
        Devices.broadcast_remote_access_change(updated)
        {:reply, {:ok, updated}, state}

      {:error, _} = error ->
        {:reply, error, state}
    end
  end

  def handle_call({:close_remote_access_lease, lease_ref}, _from, state) do
    {reply, state} = pop_remote_access_lease(state, lease_ref)
    {:reply, reply, state}
  end

  def handle_call({:close_remote_access_leases_for, owner}, _from, state) do
    lease_refs =
      state.leases
      |> Enum.filter(fn {_lease_ref, lease} -> lease.owner == owner end)
      |> Enum.map(fn {lease_ref, _lease} -> lease_ref end)

    {device_ids, state} =
      Enum.reduce(lease_refs, {MapSet.new(), state}, fn lease_ref, {device_ids, state} ->
        case pop_remote_access_lease(state, lease_ref) do
          {{:ok, device_id, _owner}, state} ->
            {MapSet.put(device_ids, device_id), state}

          {:ok, state} ->
            {device_ids, state}
        end
      end)

    {:reply, device_ids, state}
  end

  def handle_call({:remote_access_lease_active?, lease_ref}, _from, state) do
    {:reply, RemoteAccess.active?(lease_ref), state}
  end

  def handle_call(:sync_remote_access_leases, _from, state) do
    {:reply, :ok, state}
  end

  @impl true
  def handle_info({:remote_access_lease_expired, lease_ref}, state) do
    case pop_remote_access_lease(state, lease_ref) do
      {{:ok, device_id, owner}, state} ->
        notify_remote_access_owner(owner, lease_ref)
        Devices.broadcast_remote_access_change(device_id)
        {:noreply, state}

      {:ok, state} ->
        {:noreply, state}
    end
  end

  def handle_info({:DOWN, monitor, :process, _pid, _reason}, state) do
    case find_remote_access_lease_by_monitor(state, monitor) do
      {lease_ref, %{device_id: device_id}} -> handle_remote_access_owner_down(state, lease_ref, device_id)
      nil -> {:noreply, state}
    end
  end

  defp handle_remote_access_owner_down(state, lease_ref, device_id) do
    case pop_remote_access_lease(state, lease_ref) do
      {{:ok, ^device_id, _owner}, state} ->
        Devices.broadcast_remote_access_change(device_id)
        {:noreply, state}

      {:ok, state} ->
        {:noreply, state}
    end
  end

  defp restore_remote_access_leases(state) do
    leases = RemoteAccess.restore()
    Provisioning.reconcile_lease_expiries()
    state = Enum.reduce(leases, state, &restore_lease/2)

    # Leases can expire or be deleted while the manager is down.
    for {id, _} <- :ets.tab2list(state.owners), not Map.has_key?(state.leases, id) do
      :ets.delete(state.owners, id)
    end

    state
  end

  defp restore_lease(lease, state) do
    owner = :ets.lookup_element(state.owners, lease.id, 2, nil)

    state =
      if lease.owner_kind == "session" and not live_owner?(owner) do
        {:ok, _} = RemoteAccess.close(lease.id)
        state
      else
        cache_remote_access_lease(state, lease, owner)
      end

    Devices.broadcast_remote_access_change(lease.device_id)
    state
  end

  defp live_owner?(nil), do: false
  defp live_owner?(pid), do: node(pid) != node() or Process.alive?(pid)

  defp cache_remote_access_lease(state, lease, owner) do
    state = drop_cached_remote_access_lease(state, lease.id)

    cached = %{
      device_id: lease.device_id,
      owner: owner,
      timer: schedule_remote_access_expiry(lease.id, lease.expires_at),
      monitor: if(lease.owner_kind == "session", do: monitor_session(state.owners, lease.id, owner))
    }

    put_remote_access_lease(state, lease.id, cached)
  end

  defp put_remote_access_lease(state, lease_ref, lease) do
    device_refs = Map.update(state.device_refs, lease.device_id, MapSet.new([lease_ref]), &MapSet.put(&1, lease_ref))
    leases = Map.put(state.leases, lease_ref, lease)
    %{state | leases: leases, device_refs: device_refs}
  end

  defp pop_remote_access_lease(state, lease_ref) do
    cached = Map.get(state.leases, lease_ref)

    case RemoteAccess.close(lease_ref) do
      {:ok, {_updated, lease}} ->
        owner = %{pid: if(cached, do: cached.owner), kind: lease.owner_kind, id: lease.owner_id}
        state = drop_cached_remote_access_lease(state, lease_ref)
        {{:ok, lease.device_id, owner}, state}

      {:ok, nil} ->
        {:ok, drop_cached_remote_access_lease(state, lease_ref)}
    end
  end

  defp drop_cached_remote_access_lease(state, lease_ref) do
    case Map.pop(state.leases, lease_ref) do
      {nil, _} ->
        state

      {%{device_id: device_id, timer: timer, monitor: monitor}, leases} ->
        :ets.delete(state.owners, lease_ref)
        Process.cancel_timer(timer)
        demonitor_remote_access_owner(monitor)
        %{state | leases: leases, device_refs: delete_remote_access_device_ref(state.device_refs, device_id, lease_ref)}
    end
  end

  defp delete_remote_access_device_ref(device_refs, device_id, lease_ref) do
    refs =
      device_refs
      |> Map.get(device_id, MapSet.new())
      |> MapSet.delete(lease_ref)

    if MapSet.size(refs) == 0 do
      Map.delete(device_refs, device_id)
    else
      Map.put(device_refs, device_id, refs)
    end
  end

  defp find_remote_access_lease_by_monitor(state, monitor) do
    Enum.find(state.leases, fn {_lease_ref, lease} -> lease.monitor == monitor end)
  end

  defp monitor_session(owners, id, owner) do
    :ets.insert(owners, {id, owner})
    Process.monitor(owner)
  end

  defp demonitor_remote_access_owner(nil), do: false
  defp demonitor_remote_access_owner(monitor), do: Process.demonitor(monitor, [:flush])

  defp notify_remote_access_owner(%{kind: "provisioning"}, lease_ref) do
    if pid = Process.whereis(Provisioning), do: send(pid, {:remote_access_lease_expired, lease_ref})
  end

  defp notify_remote_access_owner(%{pid: pid}, lease_ref) when is_pid(pid) do
    send(pid, {:remote_access_lease_expired, lease_ref})
  end

  defp notify_remote_access_owner(_owner, _lease_ref), do: :ok

  defp schedule_remote_access_expiry(lease_ref, %DateTime{} = expires_at) do
    delay_ms = max(DateTime.diff(expires_at, DateTime.utc_now(), :millisecond), 1)
    Process.send_after(self(), {:remote_access_lease_expired, lease_ref}, delay_ms)
  end
end
