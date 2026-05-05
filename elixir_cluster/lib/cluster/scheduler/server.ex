defmodule Cluster.Scheduler.Server do
  use GenServer
  require Logger

  @dets_table :scheduler_state

  # ---------------------------------------------------------------------------
  # Public API
  # ---------------------------------------------------------------------------

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, [], name: __MODULE__)
  end

  def enqueue(plan, origin_pid) do
    GenServer.call(__MODULE__, {:enqueue, plan, origin_pid})
  end

  def next_assignable(capabilities) do
    GenServer.call(__MODULE__, {:next_assignable, capabilities})
  end

  # Returns {:ok, task} | {:error, reason}
  def assign(task_id, agent_id) do
    GenServer.call(__MODULE__, {:assign, task_id, agent_id})
  end

  def complete(task_id, report) do
    GenServer.cast(__MODULE__, {:complete, task_id, report})
  end

  def fail(task_id, reason) do
    GenServer.cast(__MODULE__, {:fail, task_id, reason})
  end

  def reassign(task_id) do
    GenServer.cast(__MODULE__, {:reassign, task_id})
  end

  def reassign_agent(agent_id) do
    GenServer.cast(__MODULE__, {:reassign_agent, agent_id})
  end

  # ---------------------------------------------------------------------------
  # GenServer callbacks
  # ---------------------------------------------------------------------------

  @impl true
  def init(_) do
    dets_path = dets_file()
    dets_dir = Path.dirname(dets_path)
    File.mkdir_p!(dets_dir)

    {:ok, _} = :dets.open_file(@dets_table, file: String.to_charlist(dets_path))

    state =
      case :dets.lookup(@dets_table, :state) do
        [{:state, saved}] ->
          Logger.info("[Scheduler] Recovered state from DETS")
          saved

        [] ->
          initial_state()
      end

    {:ok, state}
  end

  @impl true
  def handle_call({:enqueue, plan, origin_pid}, _from, state) do
    plan_id = plan["id"]
    plans = Map.put(state.plans, plan_id, %{plan: plan, origin_pid: origin_pid})
    tasks = plan["tasks"] || []
    completed_ids = MapSet.new(Map.keys(state.completed))

    {ready, not_ready} =
      Enum.split_with(tasks, fn t ->
        Enum.all?(t["depends_on"] || [], &MapSet.member?(completed_ids, &1))
      end)

    new_queue = state.queue ++ Enum.map(ready, fn t -> {t["id"], t, plan_id} end)
    new_waiting = state.waiting ++ Enum.map(not_ready, fn t -> {t["id"], t, plan_id} end)

    new_state = persist(%{state | plans: plans, queue: new_queue, waiting: new_waiting})
    notify_watchdog(new_state)
    {:reply, :ok, new_state}
  end

  def handle_call({:next_assignable, capabilities}, _from, state) do
    cap_set = MapSet.new(capabilities)
    assigned_ids = MapSet.new(Map.keys(state.assignments))

    result =
      Enum.find(state.queue, fn {id, task, _plan_id} ->
        not MapSet.member?(assigned_ids, id) and
          MapSet.subset?(MapSet.new(task["requires"] || []), cap_set)
      end)

    case result do
      {_id, task, _plan_id} -> {:reply, {:ok, task}, state}
      nil -> {:reply, :none, state}
    end
  end

  def handle_call({:assign, task_id, agent_id}, _from, state) do
    case Enum.find(state.queue, fn {id, _, _} -> id == task_id end) do
      nil ->
        {:reply, {:error, :not_found}, state}

      {^task_id, task, _plan_id} ->
        new_queue = Enum.reject(state.queue, fn {id, _, _} -> id == task_id end)
        # Attempts persist across fail/requeue cycles via state.attempts —
        # the assignments map alone is not enough since fail deletes it.
        attempt = Map.get(state.attempts, task_id, 0) + 1
        attempts = Map.put(state.attempts, task_id, attempt)
        assignments = Map.put(state.assignments, task_id, {agent_id, attempt, task})

        new_state =
          persist(%{
            state
            | queue: new_queue,
              assignments: assignments,
              attempts: attempts
          })

        {:reply, {:ok, task}, new_state}
    end
  end

  @impl true
  def handle_cast({:complete, task_id, report}, state) do
    assignments = Map.delete(state.assignments, task_id)
    attempts = Map.delete(state.attempts, task_id)
    completed = Map.put(state.completed, task_id, report)
    plan_id = plan_id_for(state, task_id)

    new_state =
      persist(%{
        state
        | assignments: assignments,
          attempts: attempts,
          completed: completed
      })

    new_state = unlock_deps(new_state, task_id)
    notify_watchdog(new_state)
    maybe_finish_plan(new_state, plan_id)

    {:noreply, new_state}
  end

  def handle_cast({:fail, task_id, reason}, state) do
    case Map.get(state.assignments, task_id) do
      nil ->
        {:noreply, state}

      {_agent_id, attempt_count, task} ->
        assignments = Map.delete(state.assignments, task_id)
        max_attempts = task["max_attempts"] || 3
        plan_id = plan_id_for(state, task_id)

        if attempt_count >= max_attempts do
          failed = Map.put(state.failed, task_id, reason)
          attempts = Map.delete(state.attempts, task_id)

          new_state =
            persist(%{
              state
              | assignments: assignments,
                attempts: attempts,
                failed: failed
            })

          origin_pid = get_in(state.plans, [plan_id, :origin_pid])
          if origin_pid do
            send(origin_pid, {:push, %{"type" => "plan.failed", "task_id" => task_id, "reason" => reason}})
          end

          {:noreply, new_state}
        else
          new_queue = state.queue ++ [{task_id, task, plan_id}]
          new_state = persist(%{state | assignments: assignments, queue: new_queue})
          notify_watchdog(new_state)
          {:noreply, new_state}
        end
    end
  end

  def handle_cast({:reassign, task_id}, state) do
    case Map.get(state.assignments, task_id) do
      nil ->
        {:noreply, state}

      {_agent_id, _count, task} ->
        plan_id = plan_id_for(state, task_id)
        assignments = Map.delete(state.assignments, task_id)
        new_queue = state.queue ++ [{task_id, task, plan_id}]
        new_state = persist(%{state | assignments: assignments, queue: new_queue})
        notify_watchdog(new_state)
        {:noreply, new_state}
    end
  end

  def handle_cast({:reassign_agent, agent_id}, state) do
    task_ids =
      state.assignments
      |> Enum.filter(fn {_tid, {aid, _count, _task}} -> aid == agent_id end)
      |> Enum.map(fn {tid, _} -> tid end)

    new_state =
      Enum.reduce(task_ids, state, fn task_id, acc ->
        case Map.get(acc.assignments, task_id) do
          nil ->
            acc

          {_agent_id, _count, task} ->
            plan_id = plan_id_for(acc, task_id)
            assignments = Map.delete(acc.assignments, task_id)
            new_queue = acc.queue ++ [{task_id, task, plan_id}]
            %{acc | assignments: assignments, queue: new_queue}
        end
      end)

    if new_state != state do
      new_state = persist(new_state)
      notify_watchdog(new_state)
      {:noreply, new_state}
    else
      {:noreply, state}
    end
  end

  @impl true
  def terminate(_reason, _state) do
    :dets.close(@dets_table)
  end

  # ---------------------------------------------------------------------------
  # Private helpers
  # ---------------------------------------------------------------------------

  defp initial_state do
    %{
      queue: [],
      waiting: [],
      assignments: %{},
      attempts: %{},
      completed: %{},
      failed: %{},
      plans: %{}
    }
  end

  defp persist(state) do
    :dets.insert(@dets_table, {:state, state})
    state
  end

  defp plan_id_for(state, task_id) do
    Enum.find_value(state.plans, fn {plan_id, %{plan: plan}} ->
      if Enum.any?(plan["tasks"] || [], &(&1["id"] == task_id)), do: plan_id
    end)
  end

  defp unlock_deps(state, completed_task_id) do
    completed_ids = MapSet.new(Map.keys(state.completed))

    {newly_ready, still_waiting} =
      Enum.split_with(state.waiting, fn {_id, task, _plan_id} ->
        deps = task["depends_on"] || []
        completed_task_id in deps and Enum.all?(deps, &MapSet.member?(completed_ids, &1))
      end)

    if newly_ready == [] do
      state
    else
      %{state | queue: state.queue ++ newly_ready, waiting: still_waiting}
    end
  end

  defp maybe_finish_plan(_state, nil), do: :ok

  defp maybe_finish_plan(state, plan_id) do
    case Map.get(state.plans, plan_id) do
      nil ->
        :ok

      %{plan: plan, origin_pid: origin_pid} ->
        task_ids = MapSet.new(Enum.map(plan["tasks"] || [], & &1["id"]))
        completed_ids = MapSet.new(Map.keys(state.completed))
        failed_ids = MapSet.new(Map.keys(state.failed))

        cond do
          not MapSet.disjoint?(task_ids, failed_ids) ->
            :ok

          MapSet.subset?(task_ids, completed_ids) ->
            summary = "Plan #{plan_id} complete — #{MapSet.size(task_ids)} task(s) finished."
            if origin_pid, do: send(origin_pid, {:push, %{"type" => "plan.complete", "summary" => summary}})

          true ->
            :ok
        end
    end
  end

  defp notify_watchdog(state) do
    ready_tasks = Enum.map(state.queue, fn {_id, task, _plan_id} -> task end)

    if ready_tasks != [] do
      Cluster.Scheduler.Watchdog.tasks_available(ready_tasks)
    end
  end

  defp dets_file do
    data_dir =
      System.get_env("CLUSTER_DATA_DIR") ||
        Path.join(System.user_home!(), ".cluster")

    Path.join(data_dir, "scheduler.dets")
  end
end
