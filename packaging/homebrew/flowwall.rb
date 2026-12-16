class Flowwall < Formula
  desc "Official CLI for FlowWall AI — canvases, batch factory, code animation, and DetailX 4K"
  homepage "https://www.flowwall.ai/cli"
  url "https://registry.npmjs.org/@flowwall/cli/-/cli-0.1.0.tgz"
  sha256 "REPLACE_WITH_RELEASE_TARBALL_SHA256"
  license "MIT"

  depends_on "node@20"
  depends_on "ffmpeg" => :recommended

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    assert_match "FlowWall AI CLI", shell_output("#{bin}/flowwall --help")
  end
end
