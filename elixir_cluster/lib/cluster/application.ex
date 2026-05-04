defmodule Cluster.Application do
  use Application

  @impl true
  def start(_type, _args) do
    port = Application.fetch_env!(:elixir_cluster, :port)

    children = [
      Cluster.Scheduler.Server,
      Cluster.Scheduler.Watchdog,
      Cluster.Worker.Registry.child_spec([]),
      Cluster.Worker.Supervisor.child_spec([]),
      {Bandit, plug: Cluster.Web.Router, scheme: :http, port: port}
    ]

    opts = [strategy: :one_for_one, name: Cluster.Supervisor]
    Supervisor.start_link(children, opts)
  end
end
