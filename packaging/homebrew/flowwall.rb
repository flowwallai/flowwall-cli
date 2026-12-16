class Flowwall < Formula
  desc "Official CLI for FlowWall AI — canvases, batch factory, code animation, and DetailX 4K"
  homepage "https://www.flowwall.ai/cli"
  # Tarball & SHA256SUMS.txt are built and attached automatically by .github/workflows/release.yml
  url "https://github.com/flowwallai/flowwall-cli/releases/download/v0.1.1/flowwall-cli-0.1.1.tgz"
  sha256 "REPLACE_WITH_GITHUB_RELEASE_TARBALL_SHA256"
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
