defmodule Cluster.Web.WsHandler do
  @behaviour WebSock
  require Logger

  # ---------------------------------------------------------------------------
  # Public helper — called by Watchdog/Scheduler to push to a connection
  # ---------------------------------------------------------------------------

  def push(handler_pid, msg) do
    send(handler_pid, {:push, msg})
  end

  # ---------------------------------------------------------------------------
  # WebSock callbacks
  # ---------------------------------------------------------------------------

  @impl WebSock
  def init(_opts) do
    {:ok, %{agent_id: nil, agent_pid: nil}}
  end

  @impl WebSock
  def handle_in({json, [opcode: :text]}, state) do
    case Jason.decode(json) do
      {:ok, msg} ->
        handle_message(msg, state)

      {:error, _} ->
        Logger.warning("[WsHandler] Received invalid JSON")
        {:ok, state}
    end
  end

  def handle_in({_data, [opcode: :binary]}, state) do
    {:ok, state}
  end

  @impl WebSock
  def handle_info({:push, msg}, state) do
    case Jason.encode(msg) do
      {:ok, json} ->
        {:push, {:text, json}, state}

      {:error, reason} ->
        Logger.error("[WsHandler] Failed to encode push message: #{inspect(reason)}")
        {:ok, state}
    end
  end

  def handle_info(_msg, state) do
    {:ok, state}
  end

  @impl WebSock
  def terminate(_reason, state) do
    if state.agent_id do
      Cluster.Scheduler.Watchdog.agent_disconnected(state.agent_id)
    end

    :ok
  end

  # ---------------------------------------------------------------------------
  # Message routing
  # ---------------------------------------------------------------------------

  defp handle_message(%{"type" => "register", "agent_id" => agent_id, "capabilities" => caps}, state) do
    args = {agent_id, caps, self()}

    agent_pid =
      case Cluster.Worker.Supervisor.start_worker(Cluster.Worker.Agent.child_spec(args)) do
        {:ok, pid} -> pid
        {:error, {:already_started, pid}} -> pid
      end

    Cluster.Scheduler.Watchdog.agent_connected(agent_id, self(), caps)

    {:ok, %{state | agent_id: agent_id, agent_pid: agent_pid}}
  end

  defp handle_message(%{"type" => "heartbeat", "agent_id" => _agent_id, "load" => load, "ts" => ts}, state) do
    if state.agent_pid do
      send(state.agent_pid, {:heartbeat, load, ts})
    end

    {:ok, state}
  end

  defp handle_message(%{"type" => "accept", "task_id" => task_id}, state) do
    if state.agent_pid do
      send(state.agent_pid, {:accept, task_id})
    end

    {:ok, state}
  end

  defp handle_message(%{"type" => "decline", "task_id" => task_id}, state) do
    if state.agent_pid do
      send(state.agent_pid, {:decline, task_id})
    end

    {:ok, state}
  end

  defp handle_message(%{"type" => "complete", "task_id" => task_id, "report" => report}, state) do
    if state.agent_pid do
      send(state.agent_pid, {:complete, task_id, report})
    end

    {:ok, state}
  end

  defp handle_message(%{"type" => "error", "task_id" => task_id, "reason" => reason}, state) do
    if state.agent_pid do
      send(state.agent_pid, {:error, task_id, reason})
    end

    {:ok, state}
  end

  defp handle_message(%{"type" => "plan", "plan" => plan}, state) do
    Cluster.Scheduler.Server.enqueue(plan, self())
    {:ok, state}
  end

  defp handle_message(msg, state) do
    Logger.warning("[WsHandler] Unknown message type: #{inspect(msg["type"])}")
    {:ok, state}
  end
end
