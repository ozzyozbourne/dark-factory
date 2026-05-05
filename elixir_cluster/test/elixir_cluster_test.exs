defmodule ClusterTest do
  use ExUnit.Case

  test "application module is loaded" do
    assert Code.ensure_loaded?(Cluster.Application)
    assert Code.ensure_loaded?(Cluster.Scheduler.Server)
    assert Code.ensure_loaded?(Cluster.Scheduler.Watchdog)
    assert Code.ensure_loaded?(Cluster.Worker.PortWorker)
    assert Code.ensure_loaded?(Cluster.Web.WsHandler)
  end
end
