defmodule Nixstasis.Provisioning.HTTPClientTest do
  use ExUnit.Case, async: true

  alias Nixstasis.Provisioning.HTTPClient

  @small_limit 64

  test "submit aborts an oversized accepted response before JSON decoding" do
    body = Jason.encode!(%{"job_id" => "job-1", "padding" => String.duplicate("x", 256)})

    assert {:error, {:response_too_large, 202, @small_limit}} =
             HTTPClient.submit("http://atom.test/api/config", "config", "config.toml",
               max_response_bytes: @small_limit,
               plug: response_plug(202, body)
             )
  end

  test "submit applies the receive budget to error responses" do
    body = Jason.encode!(%{"error" => String.duplicate("x", 256)})

    assert {:error, {:response_too_large, 500, @small_limit}} =
             HTTPClient.submit("http://atom.test/api/config", "config", "config.toml",
               max_response_bytes: @small_limit,
               plug: response_plug(500, body)
             )
  end

  @tag capture_log: true
  test "a job request that exits returns its reason without taking down the caller" do
    assert {:error, {:transport, :connection_lost}} =
             HTTPClient.get_job("http://atom.test/api/jobs/job-1", plug: fn _ -> exit(:connection_lost) end)
  end

  test "an unfinished request still expires if the caller stops" do
    parent = self()

    plug = fn conn ->
      send(parent, {:request, self()})

      receive do
        :release -> Plug.Conn.send_resp(conn, 200, "{}")
      end
    end

    caller = spawn(fn -> HTTPClient.get_job("http://atom.test/job", plug: plug, request_timeout_ms: 500) end)
    assert_receive {:request, worker}, 2_000
    monitor = Process.monitor(worker)

    try do
      Process.exit(caller, :kill)
      assert_receive {:DOWN, ^monitor, :process, ^worker, _}, 2_000
    after
      send(worker, :release)
    end
  end

  test "get_job aborts an oversized polling response before JSON decoding" do
    body = Jason.encode!(%{"id" => "job-1", "state" => "running", "padding" => String.duplicate("x", 256)})

    assert {:error, {:response_too_large, 200, @small_limit}} =
             HTTPClient.get_job("http://atom.test/api/jobs/job-1",
               max_response_bytes: @small_limit,
               plug: response_plug(200, body)
             )
  end

  test "a slow stream cannot extend a job request beyond its total budget" do
    {:ok, listener} = :gen_tcp.listen(0, [:binary, ip: {127, 0, 0, 1}, active: false])
    {:ok, port} = :inet.port(listener)
    url = "http://127.0.0.1:#{port}/job"

    # Warm the HTTP stack before measuring a deadline on a cold test VM.
    warmup = Task.async(fn -> HTTPClient.get_job(url) end)
    {:ok, socket} = :gen_tcp.accept(listener, 5_000)
    {:ok, _} = :gen_tcp.recv(socket, 0, 5_000)
    :ok = :gen_tcp.send(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
    :gen_tcp.close(socket)
    assert {:ok, %{}} = Task.await(warmup)

    server =
      Task.async(fn ->
        {:ok, stream} = :gen_tcp.accept(listener, 3_000)
        {:ok, _} = :gen_tcp.recv(stream, 0, 3_000)
        :ok = :gen_tcp.send(stream, "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n")

        Enum.reduce_while(1..40, 0, fn _, n ->
          Process.sleep(100)

          case :gen_tcp.send(stream, " ") do
            :ok -> {:cont, n + 1}
            {:error, _} -> {:halt, n}
          end
        end)
      end)

    started = System.monotonic_time(:millisecond)

    assert {:error, {:transport, :timeout}} =
             HTTPClient.get_job(url, request_timeout_ms: 1_000)

    assert System.monotonic_time(:millisecond) - started < 2_000
    assert Task.await(server, 2_000) in 1..39
    :gen_tcp.close(listener)
  end

  test "bounded responses are assembled and decoded normally" do
    body = Jason.encode!(%{"job_id" => "job-1", "job_url" => "/api/jobs/job-1", "state" => "submitted"})

    assert {:ok, %{"job_id" => "job-1", "state" => "submitted"}} =
             HTTPClient.submit("http://atom.test/api/config", "config", "config.toml",
               max_response_bytes: 256,
               plug: response_plug(202, body)
             )
  end

  test "the streaming collector halts without retaining the chunk that crosses the limit" do
    into = HTTPClient.bounded_response_into(8)
    request = Req.new()
    response = Req.Response.new()

    assert {:cont, {^request, response}} = into.({:data, "1234"}, {request, response})
    assert {:bounded_response, 4, ["1234"]} = response.body

    assert {:halt, {^request, response}} = into.({:data, "56789"}, {request, response})
    assert response.body == {:response_too_large, 8}
  end

  defp response_plug(status, body) do
    fn conn -> Plug.Conn.send_resp(conn, status, body) end
  end
end
