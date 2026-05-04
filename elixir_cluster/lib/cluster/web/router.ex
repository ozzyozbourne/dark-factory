defmodule Cluster.Web.Router do
  @behaviour Plug

  @impl Plug
  def init(opts), do: opts

  @impl Plug
  def call(conn, _opts) do
    WebSockAdapter.upgrade(conn, Cluster.Web.WsHandler, [], [])
  end
end
